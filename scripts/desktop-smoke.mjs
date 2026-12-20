import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { git, gitBinary, repoRoot } from '../core/git.mjs';
import { makeHandler } from '../core/hooks-config.mjs';
import { openStore, put, savePolicy, snapshot } from '../core/store.mjs';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const root = resolve('work/desktop-smoke-' + randomUUID().slice(0, 8));
const profile = join(root, 'profile');
const repo = join(root, 'sample repo');
mkdirSync(repo, {recursive: true});
mkdirSync(profile);
git(repo, ['init']);
git(repo, ['config', 'user.email', 'test@example.invalid']);
git(repo, ['config', 'user.name', 'Test']);
writeFileSync(join(repo, 'main.ts'), 'export const oldValue: any = 1;\n');
git(repo, ['add', '.']);
git(repo, ['commit', '-m', 'test fixture']);

const application = resolve(process.argv[2] ?? 'work/packages/win-unpacked/Bgent.exe');
const entryArgs = process.argv[3] === 'dev' ? [resolve('.')] : [];
const id = randomUUID();
const home = join(root, 'codex home');
mkdirSync(home);
const hookFile = join(home, 'hooks.json');
const dbFile = join(profile, 'guard.sqlite3');
const runner = entryArgs.length ? resolve('core/hook.mjs') : join(application, '../resources/core/hook.mjs');
const handler = makeHandler(application, runner, dbFile, id, gitBinary);
writeFileSync(hookFile, JSON.stringify({hooks: {SessionStart: [{hooks: [handler]}]}}));
const db = openStore(dbFile);
savePolicy(db, {root: repo, hookId: id, language: 'en'});
put(db, 'installation', {events: ['SessionStart'], path: hookFile, version: 'isolated desktop fixture', backup: null, handler});
db.close();

const port = await new Promise((done) => {
  const socket = createServer();
  socket.listen(0, '127.0.0.1', () => {
    const number = socket.address().port;
    socket.close(() => done(number));
  });
});
const child = spawn(application, [...entryArgs, '--user-data-dir=' + profile, '--remote-debugging-port=' + port], {
  cwd: root, env: {...process.env, CODEX_HOME: home}, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (data) => { stderr = (stderr + data).slice(-4000); });
let ws;
try {
  let target;
  for (let attempt = 0; attempt < 75 && !target; attempt++) {
    try {
      const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
      target = list.find((item) => item.type === 'page' && item.url.includes('dist/index.html'));
    } catch {}
    if (!target && child.exitCode != null) throw Error('Desktop exited: ' + child.exitCode + '\n' + stderr);
    if (!target) await sleep(200);
  }
  assert.ok(target, stderr);
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, fail) => { ws.addEventListener('open', done, {once: true}); ws.addEventListener('error', fail, {once: true}); });
  let sequence = 0;
  function call(method, params = {}) {
    return new Promise((done, fail) => {
      const id = ++sequence;
      const timeout = setTimeout(() => {ws.removeEventListener('message', onMessage); fail(Error(method + ' timed out.'));}, 25000);
      function onMessage(event) {
        const response = JSON.parse(event.data);
        if (response.id !== id) return;
        clearTimeout(timeout);
        ws.removeEventListener('message', onMessage);
        if (response.error) fail(Error(response.error.message));
        else done(response.result);
      }
      ws.addEventListener('message', onMessage);
      ws.send(JSON.stringify({id, method, params}));
    });
  }
  const evaluate = async (expression) => {
    const result = await call('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
    if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const invoke = async (name, payload) => {
    const result = await evaluate('window.bgent.invoke(' + JSON.stringify(name) + ',' + (JSON.stringify(payload) ?? 'undefined') + ')');
    assert.equal(result.ok, true, result.error);
    return result.result;
  };
  let body = '';
  for (let attempt = 0; attempt < 40 && !body.includes('Hooks not installed') && !body.includes('Awaiting first event'); attempt++) {
    body = await evaluate('document.body?.innerText ?? ""');
    if (!body.includes('Awaiting first event')) await sleep(250);
  }
  assert.match(body, /Supervision overview/);
  assert.match(body, /Awaiting first event/);

  function invokeHook(fixture) {
    const execution = process.platform === 'win32' ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', handler.commandWindows], {
      input: JSON.stringify(fixture), encoding: 'utf8', timeout: 12_000, windowsHide: true,
    }) : spawnSync('/bin/sh', ['-c', handler.command], {input: JSON.stringify(fixture), encoding: 'utf8', timeout: 5000});
    assert.equal(execution.status, 0, execution.stderr);
    return JSON.parse(execution.stdout);
  }
  const fixture = {cwd: repo, hook_event_name: 'SessionStart', session_id: 'desktop-fixture'};
  assert.deepEqual(invokeHook(fixture), {});
  const first = await invoke('status');
  assert.equal(first.listener?.event, 'SessionStart');
  assert.equal(first.policy.root, repoRoot(repo));
  assert.equal(first.policy.authorizeRetryGuard, false);

  const protectedTest = join(repo, 'strict.test.ts');
  writeFileSync(protectedTest, 'test("keep", () => expect(1).toBe(1));\n');
  await invoke('checkpoint', {goal: 'Preserve existing implementation', criteria: 'Added test is enabled', includeRecovery: true});
  assert.equal((await invoke('status')).recovery.files, 2);
  await invoke('policy', {mode: 'strict', authorizeTestIntegrity: true, authorizeRetryGuard: true, failures: 2});
  const test = {...fixture, hook_event_name: 'PreToolUse', turn_id: 'desktop-turn', tool_name: 'Bash',
    tool_input: {command: 'npm test'}};
  for (const tool_use_id of ['first', 'second']) {
    assert.deepEqual(invokeHook({...test, tool_use_id}), {});
    invokeHook({...test, tool_use_id, hook_event_name: 'PostToolUse', tool_response: {exit_code: 1, output: 'fixture failure'}});
  }
  assert.equal(invokeHook({...test, tool_use_id: 'third'}).hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal((await invoke('status')).events[0].code, 'blocked-test-retry');
  const blocked = invokeHook({...fixture, hook_event_name: 'PreToolUse', turn_id: 'desktop-turn', tool_use_id: 'test-patch',
    tool_name: 'apply_patch', tool_input: {command: '*** Begin Patch\n*** Delete File: strict.test.ts\n*** End Patch'}});
  assert.equal(blocked.hookSpecificOutput?.permissionDecision, 'deny');
  assert.ok(existsSync(protectedTest));
  writeFileSync(join(repo, 'main.test.ts'), 'test.skip("fixture", () => {});\n');
  const report = await invoke('scan');
  assert.equal(report.partial, false);
  assert.ok(report.findings.some((item) => item.code === 'test-disabled'));
  await invoke('policy', {language: 'zh', paused: true});
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const text = await evaluate('document.body.innerText');
    if (text.includes('监督总览') && text.includes('已暂停')) break;
    await sleep(200);
  }
  assert.match(await evaluate('document.body.innerText'), /监督总览/);
  assert.match(await evaluate('document.body.innerText'), /已暂停/);
  await evaluate('[...document.querySelectorAll("nav button")].find((b) => b.innerText === "工作区").click()');
  assert.match(await evaluate('document.body.innerText'), /禁用或跳过测试/);
  await evaluate('[...document.querySelectorAll("nav button")].find((b) => b.innerText === "总览").click()');
  await sleep(400);
  await call('Page.enable');
  const image = await call('Page.captureScreenshot', {format: 'png'});
  writeFileSync(resolve('work/bgent-desktop-smoke.png'), Buffer.from(image.data, 'base64'));
  const verification = openStore(dbFile, {existing: true});
  try {
    assert.ok(snapshot(verification).check.findings.some((item) => item.code === 'test-disabled'));
  } finally { verification.close(); }
  console.log(JSON.stringify({packaged: !entryArgs.length, hookRunner: 'passed', checkpoint: 'passed', scan: 'passed',
    navigation: 'passed', pause: 'passed', locale: 'zh-CN', integrity: 'passed', retryGuard: 'passed', recoveryCapture: 'passed',
    screenshot: existsSync(resolve('work/bgent-desktop-smoke.png'))}));
} finally {
  ws?.close();
  child.kill();
}

