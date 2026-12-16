import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { get, openStore, put, readPolicy, savePolicy, snapshot } from '../core/store.mjs';
import { processHook } from '../core/policy.mjs';
import { installationHealthy, makeHandler, mergeHooks, configureHooks, supportedEvents } from '../core/hooks-config.mjs';
import { checkWorkspace, dependencies, makeCheckpoint } from '../core/workspace.mjs';
import { absoluteFile, git, locate, repoRoot, runCheck } from '../core/git.mjs';
import { ManagedCodex, quotaWindows, tokenCounts, reserveReached } from '../core/app-server.mjs';
import { grantTestException } from '../core/patch-guard.mjs';
import { generateRules } from '../core/rules.mjs';
import { LogReader } from '../core/log-reader.mjs';
import { codexResources } from '../core/resources.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bgent-test-'));
  const dbFile = join(root, 'guard.sqlite3');
  const db = openStore(dbFile);
  t.after(() => { db.close(); rmSync(root, {recursive: true, force: true}); });
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  git(repo, ['config', 'user.name', 'Test']);
  writeFileSync(join(repo, 'main.ts'), 'export const oldValue: any = 1;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'initial']);
  return { root, db, dbFile, repo };
}
const event = (cwd, name, extra = {}) => ({
  cwd, hook_event_name: name, session_id: 'session', turn_id: 'turn', ...extra,
});
const read = (id) => ({
  tool_use_id: id, tool_name: 'Bash', tool_input: {command: 'cat main.ts'},
  tool_response: 'Process exited with code 0\nOutput:\nexport const oldValue: any = 1;',
});

test('Observe records evidence without denying or storing prompt and command text', (t) => {
  const {db, repo} = fixture(t);
  savePolicy(db, {root: repo, repeat: 2});
  processHook(db, event(repo, 'UserPromptSubmit', {prompt: 'fixture-private-text'}));
  for (const id of ['1', '2']) {
    processHook(db, event(repo, 'PreToolUse', read(id)));
    processHook(db, event(repo, 'PostToolUse', read(id)));
  }
  assert.deepEqual(processHook(db, event(repo, 'PreToolUse', read('3'))), {});
  const state = snapshot(db);
  assert.ok(state.events.some((row) => row.code === 'repeat-read'));
  assert.doesNotMatch(JSON.stringify(state.events), /cat main\.ts|fixture-private-text/);
});

test('authorized repeat protection is bounded and invalidated by edits', (t) => {
  const {db, repo} = fixture(t);
  savePolicy(db, {root: repo, repeat: 2, mode: 'balanced', authorizeRepeat: true});
  for (const id of ['1', '2']) {
    processHook(db, event(repo, 'PreToolUse', read(id)));
    processHook(db, event(repo, 'PostToolUse', read(id)));
  }
  assert.equal(processHook(db, event(repo, 'PreToolUse', read('3'))).hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(processHook(db, event(repo, 'PreToolUse', read('4'))), {});
  writeFileSync(join(repo, 'main.ts'), 'new');
  assert.deepEqual(processHook(db, event(repo, 'PreToolUse', read('5'))), {});
});

test('Strict parses scoped patches and allows when paused or outside the monitored workspace', (t) => {
  const {db, repo, root} = fixture(t);
  savePolicy(db, {root: repo, forbidden: ['LICENSE'], mode: 'strict', authorizeScope: true});
  const patch = {tool_name: 'apply_patch', tool_input: {command: '*** Begin Patch\n*** Add File: LICENSE\n+data\n*** End Patch'}};
  assert.equal(processHook(db, event(repo, 'PreToolUse', patch)).hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(processHook(db, event(root, 'PreToolUse', patch)), {});
  savePolicy(db, {paused: true});
  assert.deepEqual(processHook(db, event(repo, 'PreToolUse', patch)), {});
});

test('merges and uninstalls Bgent without losing existing handlers, with backups', (t) => {
  const {root} = fixture(t);
  const path = join(root, 'hooks.json');
  const existing = {description: 'kept', hooks: {Stop: [{matcher: '', hooks: [{type: 'command', command: 'existing'}]}]}};
  writeFileSync(path, JSON.stringify(existing));
  const handler = {type: 'command', command: 'bgent unique'};
  const backup = configureHooks(path, [handler], ['Stop'], 'install').backup;
  assert.deepEqual(JSON.parse(readFileSync(backup)), existing);
  const installed = JSON.parse(readFileSync(path));
  assert.equal(installed.hooks.Stop.length, 2);
  assert.deepEqual(mergeHooks(installed, [handler], ['Stop'], 'install'), installed);
  configureHooks(path, [handler], ['Stop'], 'remove');
  assert.deepEqual(JSON.parse(readFileSync(path)), existing);
  writeFileSync(path, 'malformed');
  assert.throws(() => configureHooks(path, [handler], ['Stop'], 'install'));
  assert.equal(readFileSync(path, 'utf8'), 'malformed');
});

test('workspace aliases preserve checkpoint identity and file containment', async (t) => {
  const {db, repo, root} = fixture(t);
  const alias = join(root, 'alias');
  const canonical = repoRoot(repo);
  symlinkSync(canonical, alias, 'junction');
  const outsideDirectory = join(root, 'outside');
  mkdirSync(outsideDirectory);
  symlinkSync(outsideDirectory, join(canonical, 'escape'), 'junction');
  symlinkSync(join(outsideDirectory, 'missing'), join(canonical, 'dangling'), 'junction');
  assert.equal(absoluteFile(canonical, canonical, join(alias, 'main.ts'))?.canonicalPath, 'main.ts');
  assert.equal(absoluteFile(canonical, canonical, join(alias, 'new.ts'))?.canonicalPath, 'new.ts');
  assert.equal(absoluteFile(canonical, canonical, join(alias, 'escape', 'new.ts')), null);
  assert.equal(absoluteFile(canonical, canonical, join(alias, 'dangling', 'new.ts')), null);
  assert.equal(absoluteFile(canonical, canonical, join(outsideDirectory, 'new.ts')), null);
  assert.equal(savePolicy(db, {root: alias, mode: 'strict', authorizeTestIntegrity: true}).root, canonical);
  put(db, 'policy', {...readPolicy(db), root: alias});
  const saved = {id: 'saved-session', model: 'fixture', at: 42};
  put(db, 'managed-threads', [{...saved, root: alias}]);
  writeFileSync(join(alias, 'case.test.ts'), 'test("kept", () => expect(value).toBe(1));\n');
  const deletion = {tool_name: 'apply_patch', tool_input: {command: '*** Begin Patch\n*** Delete File: case.test.ts\n*** End Patch'}};
  const blocked = processHook(db, event(alias, 'PreToolUse', deletion));
  assert.equal(blocked.hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal(grantTestException(db, snapshot(db).events[0].id), true);
  await makeCheckpoint(db, {root: alias, goal: 'Use an existing workspace alias', criteria: 'Capture the original repository'});
  assert.equal(readPolicy(db).root, canonical);
  assert.equal(snapshot(db).checkpoint.root, canonical);
  assert.deepEqual(new ManagedCodex(db).state().sessions, [saved]);
  put(db, 'checkpoint', {...get(db, 'checkpoint'), root: alias});
  assert.deepEqual((await checkWorkspace(db)).changed, []);
});

test('snapshot discounts existing dirty findings and detects incremental test weakening', async (t) => {
  const {db, repo} = fixture(t);
  savePolicy(db, {root: repo, maxFiles: 1});
  writeFileSync(join(repo, 'main.ts'), 'export const oldValue: any = 2;\n');
  await makeCheckpoint(db, {root: repo, goal: 'Repair one case', criteria: 'Tests pass'});
  writeFileSync(join(repo, 'main.ts'), '\nexport const oldValue: any = 2;\n');
  writeFileSync(join(repo, 'main.test.ts'), 'test.skip("check", () => {});\n');
  const report = await checkWorkspace(db);
  assert.deepEqual(report.changed, ['main.test.ts', 'main.ts']);
  assert.ok(report.findings.some((finding) => finding.code === 'test-disabled'));
  assert.ok(report.findings.some((finding) => finding.code === 'file-budget'));
  assert.ok(!report.findings.some((finding) => finding.code === 'wide-type'));
});

test('local check executes only explicit argv and reports exit evidence', async (t) => {
  const {repo} = fixture(t);
  const result = await runCheck(repo, process.execPath, ['-e', 'console.error("test output"); process.exitCode = 3'], 30_000);
  assert.equal(result.timedOut, false);
  assert.equal(result.truncated, false);
  assert.equal(result.code, 3);
  assert.match(result.output, /test output/);
});

test('local check limits retained output and still enforces the execution deadline', async t => {
  const {repo} = fixture(t);
  const verbose = await runCheck(repo, process.execPath, ['-e', 'process.stderr.write("x".repeat(150000))']);
  assert.equal(verbose.code, 0);
  assert.equal(verbose.truncated, true);
  assert.equal(verbose.output.length, 128 * 1024);
  const hung = await runCheck(repo, process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 250);
  assert.equal(hung.timedOut, true);
  assert.notEqual(hung.code, 0);
});

test('rate limits preserve official windows and token usage fields', () => {
  const pool = {limitId: 'x', primary: {usedPercent: 91, windowDurationMins: 17, resetsAt: 700}};
  const windows = quotaWindows({rateLimits: pool, rateLimitsByLimitId: {x: pool, y: {limitId: 'y', secondary: {usedPercent: 2}}}});
  assert.equal(windows.length, 2);
  assert.deepEqual(windows[0], {pool: 'x', poolId: 'x', kind: 'primary', used: 91, minutes: 17, reset: 700});
  assert.ok(reserveReached(windows, 10, 1));
  assert.ok(!reserveReached(windows, 10, 701));
  assert.equal(tokenCounts({inputTokens: 5, cachedInputTokens: 2, outputTokens: 3, reasoningOutputTokens: 1}).cached, 2);
  assert.equal(tokenCounts({input_tokens: 5, cached_input_tokens: 2}).cached, 2);
});

test('managed resume retries only an explicit unsupported excludeTurns option and starts one model turn', async (t) => {
  const {db, repo} = fixture(t);
  savePolicy(db, {root: repo});
  await makeCheckpoint(db, {root: repo, goal: 'Resume', criteria: 'One turn'});
  const root = readPolicy(db).root;
  put(db, 'managed-threads', [{id: 'known', root}]);
  const managed = new ManagedCodex(db);
  const calls = [];
  let reason = 'thread/resume timed out.';
  managed.rpc = {async call(method, params) {
    calls.push([method, params.excludeTurns]);
    if (params.excludeTurns) throw Error(reason);
    if (method === 'thread/resume') return {thread: {id: params.threadId, turns: ['private history']}};
    return {turn: {id: 'first'}};
  }};
  const request = {text: 'Continue', resume: 'known'};
  await assert.rejects(managed.run(request), /timed out/);
  assert.deepEqual(calls, [['thread/resume', true]]);
  calls.length = 0;
  reason = 'thread/resume.excludeTurns requires experimentalApi capability';
  assert.equal(await managed.run(request), 'known');
  assert.deepEqual(calls, [['thread/resume', true], ['thread/resume', undefined], ['turn/start', undefined]]);
  assert.doesNotMatch(JSON.stringify(get(db, 'managed-threads')), /private history/);
});

test('rules generation defaults to create-only behavior', (t) => {
  const {repo} = fixture(t);
  const filename = generateRules(repo, {language: 'zh', selections: ['scope', 'verify']});
  assert.match(readFileSync(filename, 'utf8'), /验收/);
  assert.throws(() => generateRules(repo, {language: 'en', selections: ['scope']}), /EEXIST/);
});

test('a valid hook command writes protocol JSON and receives real stdin without echoing payloads', (t) => {
  const {db, dbFile, repo} = fixture(t);
  savePolicy(db, {root: repo, hookId: 'installation'});
  const args = [resolve('core/hook.mjs'), dbFile, 'installation'];
  const result = spawnSync(process.execPath, args, {
    input: JSON.stringify(event(repo, 'SessionStart', {source: 'startup'})), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {});
  assert.ok(snapshot(db).events.some((row) => row.event === 'SessionStart'));
  assert.equal(readPolicy(db).hookId, 'installation');
});

test('a cloned settings form omits internal hook identities and preserves both listeners on save', (t) => {
  const {db} = fixture(t);
  savePolicy(db, {hookId: 'one', claudeHookId: 'two'});
  for (const [key, id] of [['installation', 'one'], ['claude-installation', 'two']]) {
    put(db, key, {events: []});
    put(db, 'hook-seen-' + id, {at: 42});
  }
  const {root, paused, ...settings} = structuredClone(snapshot(db).policy);
  assert.ok(!Object.hasOwn(settings, 'hookId') && !Object.hasOwn(settings, 'claudeHookId'));
  savePolicy(db, {...settings, mode: 'strict', authorizeRepeat: true});
  const updated = snapshot(db);
  assert.equal(updated.policy.authorizeRepeat, true);
  assert.equal(updated.listener.at, 42);
  assert.equal(updated.claudeListener.at, 42);
});

test('repeated failures use workspace content and reset after relevant changes', (t) => {
  const {db, repo} = fixture(t);
  savePolicy(db, {root: repo, mode: 'strict', failures: 2, authorizeRepeat: true});
  const input = {tool_name: 'Bash', tool_input: {command: 'npm test'}, tool_response: {exit_code: 1, output: 'test failed'}};
  for (const id of ['1','2']) processHook(db, event(repo, 'PostToolUse', {...input, tool_use_id: id}));
  assert.ok(snapshot(db).events.some((entry) => entry.code === 'repeat-error'));
  writeFileSync(join(repo, 'main.ts'), 'export const updated = true;\n');
  processHook(db, event(repo, 'PostToolUse', {...input, tool_use_id: '3'}));
  const latest = snapshot(db).events[0];
  assert.equal(latest.details.failures, 1);
  assert.equal(latest.code, 'tool-failure');
});

test('task scope can tighten project scope and applies to moves', async (t) => {
  const {db, repo} = fixture(t);
  savePolicy(db, {root: repo, allowed: ['.'], mode: 'strict', authorizeScope: true});
  assert.throws(() => savePolicy(db, {allowed: ['src/../']}), /Invalid path/);
  await makeCheckpoint(db, {root: repo, goal: 'Allow main.ts only', criteria: 'Keep the configured path',
    scope: {allowed: ['main.ts'], maxFiles: 1, maxDeps: 0}});
  const patch = {tool_name: 'apply_patch', tool_input: {command: '*** Begin Patch\n*** Update File: main.ts\n*** Move to: moved.ts\n*** End Patch'}};
  assert.equal(processHook(db, event(repo, 'PreToolUse', patch)).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(snapshot(db).checkpoint.scope.maxDeps, 0);
});

test('configured hook health detects a missing Bgent handler and supports quoted paths', (t) => {
  const {root} = fixture(t);
  const path = join(root, 'hooks.json');
  const handler = makeHandler(join(root, "local's bin"), join(root, 'a space.mjs'), join(root, 'guard.sqlite3'), 'identifier');
  const events = supportedEvents('codex-cli 0.174.0-alpha.17');
  const install = {path, events, handler};
  assert.equal(events.length, 13);
  configureHooks(path, [handler], events, 'install');
  assert.equal(installationHealthy(install), true);
  assert.equal(supportedEvents('unknown').length, 0);
  const replacement = makeHandler(join(root, 'new-bin'), join(root, 'a space.mjs'), join(root, 'guard.sqlite3'), 'next');
  configureHooks(path, [replacement], ['Stop'], 'install', handler, events.filter((event) => event !== 'Stop'));
  assert.equal(installationHealthy(install), false);
  assert.equal(installationHealthy({path, events: ['Stop'], handler: replacement}), true);
});

test('local log follower starts at end and stores only recognized metadata', (t) => {
  const {root, db} = fixture(t);
  const path = join(root, 'report.jsonl');
  const record = (payload) => JSON.stringify({type: 'event_msg', payload}) + '\n';
  writeFileSync(path, record({type: 'task_started', prompt: 'private earlier prompt'}));
  const watcher = new LogReader();
  watcher.select(path);
  watcher.read(db);
  assert.equal(snapshot(db).events.length, 0);
  appendFileSync(path, record({type: 'user_message', text: 'private later prompt'}));
  appendFileSync(path, record({type: 'token_count', info: {last_token_usage: {total_tokens: 17}}}));
  watcher.read(db);
  assert.equal(snapshot(db).events.length, 1);
  assert.equal(watcher.counts.total, 17);
  assert.doesNotMatch(JSON.stringify(snapshot(db).events), /private/);
});

test('analyzes all four languages, local imports and changed assertions', async (t) => {
  const {db, repo} = fixture(t);
  savePolicy(db, {root: repo});
  writeFileSync(join(repo, 'case.test.ts'), 'test("value", () => expect(1).toBe(1));');
  await makeCheckpoint(db, {root: repo, goal: 'Exercise detectors', criteria: 'Detect changed assertions'});
  writeFileSync(join(repo, 'case.test.ts'), 'test("value", () => expect(1).toBe(2));');
  writeFileSync(join(repo, 'a.js'), 'import "./b.js";');
  writeFileSync(join(repo, 'b.js'), 'import "./a.js";');
  writeFileSync(join(repo, 'test_case.py'), 'def test_example():\n    try:\n        assert 1 == 2\n    except Exception:\n        pass\n');
  writeFileSync(join(repo, 'x.rs'), 'fn x() { dbg!(1); }');
  const result = await checkWorkspace(db);
  assert.equal(result.partial, false);
  for (const code of ['review-assertion-change','dependency-cycle','empty-handler','debug-trace']) {
    assert.ok(result.findings.some((entry) => entry.code === code), code);
  }
  assert.deepEqual(dependencies('Cargo.toml', '[dependencies]\nserde = "1"\n[package]\nname = "a"'), ['serde']);
  assert.deepEqual(dependencies('pyproject.toml', '[project]\ndependencies = ["pytest>=7", "flask"]'), ['pytest','flask']);
});

test('Windows CLI discovery skips extensionless npm shell shims', {skip: process.platform !== 'win32'}, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bgent-cli-'));
  const original = process.env.PATH;
  t.after(() => {
    process.env.PATH = original;
    rmSync(root, {recursive: true, force: true});
  });
  const native = join(root, 'native');
  mkdirSync(native);
  writeFileSync(join(root, 'codex'), '#!/bin/sh\n');
  writeFileSync(join(native, 'codex.exe'), '');
  process.env.PATH = [root, native].join(';');
  assert.equal(locate('codex'), join(native, 'codex.exe'));
});

test('resource sampling rejects invalid and unrelated process IDs', async () => {
  await assert.rejects(codexResources(-1), /valid Codex process ID/);
  await assert.rejects(codexResources(process.pid), /recognized Codex process/);
});
