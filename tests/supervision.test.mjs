import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {git} from '../core/git.mjs';
import {processHook} from '../core/policy.mjs';
import {digest, openStore, savePolicy, snapshot, put, get} from '../core/store.mjs';
import {makeCheckpoint} from '../core/workspace.mjs';
import {grantTestException} from '../core/patch-guard.mjs';
import {buildEfficiencyReport} from '../core/report.mjs';

function setup(t, policy = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bgent-supervision-'));
  git(root, ['init']);
  const db = openStore(join(root, '.git', 'bgent.sqlite3'));
  t.after(() => { db.close(); rmSync(root, {recursive: true, force: true}); });
  writeFileSync(join(root, 'main.js'), 'export const answer = 42;\n');
  writeFileSync(join(root, 'main.test.js'), 'test("answer", () => assert.equal(answer, 42));\n');
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture']);
  savePolicy(db, {root, repeat: 2, mode: 'strict', authorizeRepeat: true, ...policy});
  const send = (name, extras) => processHook(db, {cwd: root, hook_event_name: name,
    session_id: 'session', turn_id: 'turn', ...extras});
  return {db, root, send};
}
function readArgs(id, command = 'cat main.js') {
  return {tool_name: 'Bash', tool_use_id: id, tool_input: {command}};
}
function pair(send, id, output = 'export const answer = 42;') {
  const input = readArgs(id);
  assert.deepEqual(send('PreToolUse', input), {});
  send('PostToolUse', {...input, tool_response: {exit_code: 0, output}});
}
const denied = (result) => result.hookSpecificOutput?.permissionDecision === 'deny';

test('read denials require a same-revision matching receipt and replay consistently', (t) => {
  const {send, root} = setup(t);
  send('PostToolUse', {...readArgs('orphan'), tool_response: {exit_code: 0, output: 'export const answer = 42;'}});
  pair(send, 'unrelated', 'some other tool output');
  pair(send, 'good1');
  pair(send, 'good2');
  assert.ok(denied(send('PreToolUse', readArgs('blocked'))));
  assert.ok(denied(send('PreToolUse', readArgs('blocked'))));
  writeFileSync(join(root, 'main.js'), 'export const answer = 21;\n');
  assert.deepEqual(send('PreToolUse', readArgs('blocked')), {});
  assert.deepEqual(send('PreToolUse', readArgs('after-edit')), {});
});

test('large or actively progressing tasks wait for an extra verified repeat', (t) => {
  const {send, db} = setup(t);
  put(db, 'task-progress', {partial: true, changed: 14, dirty: 3, lastChange: Date.now(), revision: 'evidence'});
  pair(send, '1'); pair(send, '2');
  assert.deepEqual(send('PreToolUse', readArgs('third')), {});
  send('PostToolUse', {...readArgs('third'), tool_response: {exit_code: 0, output: 'export const answer = 42;'}});
  assert.ok(denied(send('PreToolUse', readArgs('fourth'))));
});

test('real Codex flat read output verifies delivered bytes without inventing an exit code', (t) => {
  const {send, db} = setup(t);
  for (const id of ['stdout-one', 'stdout-two']) {
    const args = readArgs(id);
    send('PreToolUse', args);
    send('PostToolUse', {...args, tool_response: 'export const answer = 42;\r\n'});
  }
  const event = snapshot(db).events[0];
  assert.equal(event.code, 'read-ok');
  assert.equal(event.details.exitCode, null);
  const third = readArgs('third');
  assert.ok(denied(send('PreToolUse', third)));
  savePolicy(db, {mode: 'observe'});
  assert.deepEqual(send('PreToolUse', third), {});
});

const deletion = '*** Begin Patch\n*** Delete File: main.test.js\n*** End Patch';
const disable = '*** Begin Patch\n*** Update File: main.test.js\n@@\n-test("answer", () => assert.equal(answer, 42));\n+test.skip("answer", () => assert.equal(answer, 42));\n*** End Patch';
const patch = (send, command, id) => send('PreToolUse', {tool_name: 'apply_patch', tool_input: {command}, tool_use_id: id});

test('reused tool IDs cannot carry a stale scope or integrity decision', (t) => {
  const {send, db} = setup(t, {authorizeScope: true, forbidden: ['LICENSE'], authorizeTestIntegrity: true});
  const add = '*** Begin Patch\n*** Add File: note.txt\n+hello\n*** End Patch';
  assert.deepEqual(patch(send, add, 'same'), {});
  assert.ok(denied(patch(send, add.replace('note.txt', 'LICENSE'), 'same')));
  assert.deepEqual(patch(send, add, 'same'), {});
  savePolicy(db, {forbidden: ['note.txt']});
  assert.ok(denied(patch(send, add, 'same')));
  savePolicy(db, {forbidden: []});
  assert.deepEqual(patch(send, add, 'same'), {});
  assert.ok(denied(patch(send, deletion, 'same')));
  grantTestException(db, snapshot(db).events[0].id);
  assert.deepEqual(patch(send, deletion, 'retry'), {});
  assert.ok(denied(patch(send, disable, 'retry')));
});

test('read replays respect file revisions and per-session intervention limits', (t) => {
  const {send, root} = setup(t);
  pair(send, 'a');
  pair(send, 'b');
  assert.ok(denied(send('PreToolUse', readArgs('repeat'))));
  writeFileSync(join(root, 'main.js'), 'changed\n');
  assert.deepEqual(send('PreToolUse', readArgs('repeat')), {});
  const other = (event, input) => send(event, {...input, session_id: 'independent'});
  pair(other, 'a', 'changed');
  pair(other, 'b', 'changed');
  assert.ok(denied(other('PreToolUse', readArgs('repeat'))));
});

test('a new checkpoint clears old read evidence, while changing directories preserves the turn limit', (t) => {
  const {send, root, db} = setup(t);
  pair(send, 'first');
  pair(send, 'second');
  put(db, 'task-progress', {at: Date.now(), changed: 0});
  pair(send, 'new-first');
  pair(send, 'new-second');
  assert.ok(denied(send('PreToolUse', readArgs('limit'))));
  const fromChild = (event, input) => send(event, {...input, cwd: join(root, '.git'),
    tool_input: {command: 'cat ../main.js'}});
  pair(fromChild, 'child-first');
  pair(fromChild, 'child-second');
  assert.deepEqual(fromChild('PreToolUse', readArgs('child-limit')), {});
  assert.equal(snapshot(db).events[0].code, 'repeat-read');
});

test('replaying a post receipt after settings change does not count as a second read', (t) => {
  const {send, db} = setup(t);
  send('PreToolUse', readArgs('only'));
  savePolicy(db, {repeat: 3});
  send('PostToolUse', {...readArgs('only'), tool_response: {exit_code: 0, output: 'export const answer = 42;'}});
  assert.equal(snapshot(db).events[0].code, 'read-ok');
  savePolicy(db, {repeat: 2, authorizeScope: true});
  send('PostToolUse', {...readArgs('only'), tool_response: {exit_code: 0, output: 'export const answer = 42;'}});
  assert.deepEqual(send('PreToolUse', readArgs('second')), {});
  assert.equal(snapshot(db).events.filter((event) => event.event === 'PostToolUse').length, 1);
  send('PostToolUse', {...readArgs('second'), tool_response: {exit_code: 0, output: 'export const answer = 42;'}});
  assert.ok(denied(send('PreToolUse', readArgs('third'))));
  const audit = db.prepare("SELECT COUNT(*) AS n FROM events WHERE turn=? AND code='blocked-repeat'").get(digest('turn'));
  assert.equal(audit.n, 1);
});

test('redelivery cannot extend a consumed test exception past its original deadline', (t) => {
  const {send, db} = setup(t, {authorizeTestIntegrity: true});
  assert.ok(denied(patch(send, deletion, 'original')));
  grantTestException(db, snapshot(db).events[0].id);
  const grant = get(db, 'test-exception');
  assert.deepEqual(patch(send, deletion, 'retry'), {});
  t.mock.method(Date, 'now', () => grant.expires);
  assert.ok(denied(patch(send, deletion, 'retry')));
});

test('protects explicit test deletion and skip, with a single exact expiring exception', (t) => {
  const {send, db} = setup(t, {authorizeTestIntegrity: true});
  assert.ok(denied(patch(send, deletion, 'd')));
  assert.ok(denied(patch(send, disable, 's')));
  const event = snapshot(db).events[0];
  assert.equal(event.code, 'blocked-test-integrity');
  assert.equal(event.details.reason, 'disabled-test');
  grantTestException(db, event.id);
  assert.ok(denied(patch(send, deletion, 'd2')));
  assert.deepEqual(patch(send, disable, 's2'), {});
  assert.deepEqual(patch(send, disable, 's2'), {});
  assert.ok(denied(patch(send, disable, 's3')));
});

test('allows test-preserving moves and warns on weak assertion changes with uncertain semantics', (t) => {
  const {root, send, db} = setup(t, {authorizeTestIntegrity: true});
  const move = '*** Begin Patch\n*** Delete File: main.test.js\n*** Add File: relocated.test.js\n+test("answer", () => assert.equal(answer, 42));\n*** End Patch';
  assert.deepEqual(patch(send, move, 'move'), {});
  const assertion = disable.replace('test.skip("answer", () => assert.equal(answer, 42))', 'test("answer", () => assert.equal(true, true))');
  assert.ok(denied(patch(send, assertion, 'literal')));
  writeFileSync(join(root, 'main.test.js'), 'test("answer", () => assert.equal(answer, 43));\n');
  assert.deepEqual(patch(send, disable, 'unknown'), {});
  assert.ok(snapshot(db).events.some((event) => event.code === 'patch-unverified'));
});

test('advisory scope cannot skip test integrity and vacuous replacement is detected', (t) => {
  const {send, db} = setup(t, {authorizeTestIntegrity: true, authorizeScope: false, forbidden: ['LICENSE']});
  const mixed = deletion.replace('*** End Patch', '*** Add File: LICENSE\n+fixture\n*** End Patch');
  assert.ok(denied(patch(send, mixed, 'mixed')));
  assert.equal(snapshot(db).events[0].details.scopePath, 'LICENSE');
  const empty = disable.replace('test.skip("answer", () => assert.equal(answer, 42))', 'test("vacuous", () => {})');
  assert.ok(denied(patch(send, empty, 'empty')));
  assert.equal(snapshot(db).events[0].details.reason, 'empty-replacement-test');
});

test('task-scoped failure fingerprints detect unchanged retries across turn IDs', async (t) => {
  const {send, db, root} = setup(t, {failures: 2, authorizeRetryGuard: true});
  await makeCheckpoint(db, {root, goal: 'Fix failing acceptance test', criteria: 'Run the existing test'});
  const op = {tool_name: 'Bash', tool_input: {command: 'npm test'}};
  for (const turn of ['one', 'two']) {
    const a = {...op, turn_id: turn, tool_use_id: turn};
    send('PreToolUse', a);
    send('PostToolUse', {...a, tool_response: {exit_code: 1, output: 'AssertionError: expected 42\nDuration: ' + turn}});
  }
  assert.ok(snapshot(db).events.some((event) => event.code === 'repeat-error'));
  const previous = get(db, 'task-progress');
  assert.equal(previous.changed, 0);
  assert.deepEqual(send('PreToolUse', {...op, turn_id: 'two', tool_use_id: 'retry'}), {});
});

const retryPolicy = {failures: 2, authorizeRetryGuard: true, authorizeRepeat: false};
const failure = {exit_code: 1, output: 'private assertion failure'};
function testAttempt(send, id, response = failure, extras = {}) {
  const args = {...readArgs(id, 'npm test'), ...extras};
  assert.deepEqual(send('PreToolUse', args), {});
  send('PostToolUse', {...args, tool_response: response});
}

test('Strict declines the next unchanged test once, audits it privately and replays only while authorized', (t) => {
  const {db, send, root} = setup(t, retryPolicy);
  testAttempt(send, 'a');
  testAttempt(send, 'b');
  const retry = readArgs('c', 'npm test');
  const decision = send('PreToolUse', retry);
  assert.ok(denied(decision));
  assert.deepEqual(send('PreToolUse', retry), decision);
  const latest = snapshot(db).events[0];
  assert.equal(latest.code, 'blocked-test-retry');
  assert.equal(latest.details.matches, 2);
  const report = buildEfficiencyReport(db);
  assert.equal(report.interventions['blocked-test-retry'], 1);
  assert.equal(report.signals['repeat-error'], 1);
  assert.equal(report.measuredSavings.tokens, null);
  assert.doesNotMatch(JSON.stringify([snapshot(db).events, report, decision]), /private assertion|npm test/);
  assert.deepEqual(send('PreToolUse', readArgs('d', 'npm test')), {});
  savePolicy(db, {authorizeRetryGuard: false});
  assert.deepEqual(send('PreToolUse', retry), {});
  savePolicy(db, {authorizeRetryGuard: true});
  writeFileSync(join(root, 'main.js'), 'updated');
  assert.deepEqual(send('PreToolUse', retry), {});
});

test('test retries stay advisory by default, outside Strict, while paused or with no intervention budget', (t) => {
  const {db, send} = setup(t, {failures: 2});
  for (const [i, policy] of [{}, {mode: 'observe', authorizeRetryGuard: true}, {mode: 'balanced'},
    {mode: 'strict', maxInterventions: 0}, {maxInterventions: 1, paused: true}].entries()) {
    savePolicy(db, policy);
    for (const id of ['a', 'b', 'c']) testAttempt(send, id, failure, {turn_id: String(i)});
  }
  assert.equal(buildEfficiencyReport(db).interventions['blocked-test-retry'], undefined);
});

test('only complete, consecutive matching failures count for intervention', (t) => {
  const {send} = setup(t, retryPolicy);
  const tail = 'x'.repeat(3001);
  const variants = [
    [{...failure, exit_code: 0}], [{...failure, exit_code: 2}], [{...failure, output: 'another error'}],
    [{output: failure.output}], [{...failure, truncated: true}], [{...failure, interrupted: true}],
    [{...failure, output: ' '}], [failure, {tool_input: {command: 'npm test', timeout: 999}}],
    [failure, {agent_id: 'other'}], [failure, {session_id: 'other'}], [failure, {tool_use_id: ''}],
    [{...failure, output: 'B' + tail}, {}, {...failure, output: 'A' + tail}],
  ];
  for (const [index, [different, extras, base = failure]] of variants.entries()) {
    const turn = {turn_id: 'variant-' + index};
    testAttempt(send, 'a', base, turn);
    testAttempt(send, 'b', different, {...turn, ...extras});
    assert.deepEqual(send('PreToolUse', {...readArgs('c', 'npm test'), ...turn}), {});
  }
  for (const id of ['a', 'b']) {
    send('PostToolUse', {...readArgs(id, 'npm test'), tool_response: failure});
  }
  assert.deepEqual(send('PreToolUse', readArgs('c', 'npm test')), {});
});

test('git changes, incomplete snapshots, other tools and expired evidence invalidate a retry', (t) => {
  const {send, db, root} = setup(t, retryPolicy);
  const path = join(root, 'main.js');
  const changes = [
    () => {
      writeFileSync(path, 'new commit');
      git(root, ['add', '.']);
      git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'changed']);
    },
    () => writeFileSync(path, 'work in progress'),
    () => writeFileSync(join(root, 'new.txt'), 'first version'),
    () => writeFileSync(join(root, 'new.txt'), 'second version'),
    () => send('PreToolUse', readArgs('other', 'npm install')),
    () => send('PreCompact', {turn_id: undefined}),
    () => db.exec('UPDATE events SET at=0'),
    () => writeFileSync(join(root, 'large.bin'), Buffer.alloc(65537)),
  ];
  for (const [i, change] of changes.entries()) {
    testAttempt(send, 'a-' + i);
    testAttempt(send, 'b-' + i);
    change();
    assert.deepEqual(send('PreToolUse', readArgs('c-' + i, 'npm test')), {});
  }
});

test('shell chains, redirects, arguments and local commands never qualify for test denials', (t) => {
  const {send} = setup(t, retryPolicy);
  for (const command of ['npm test && npm run build', 'pytest > results', 'node --test\nls', 'cargo test -q', 'git status']) {
    for (const id of ['a', 'b', 'c']) testAttempt(send, id, failure, {turn_id: command, tool_input: {command}});
  }
});

test('interleaved sessions with the same turn ID keep separate retry sequences', (t) => {
  const {send} = setup(t, retryPolicy);
  const other = {session_id: 'parallel'};
  for (const id of ['first', 'second']) {
    testAttempt(send, id);
    testAttempt(send, id, failure, other);
  }
  const retry = readArgs('retry', 'npm test');
  assert.ok(denied(send('PreToolUse', retry)));
  assert.ok(denied(send('PreToolUse', {...retry, ...other})));
});

test('read and retry denials share a cooldown within a session but not across sessions', (t) => {
  const {send} = setup(t, {...retryPolicy, authorizeRepeat: true, maxInterventions: 2});
  pair(send, 'a'); pair(send, 'b');
  assert.ok(denied(send('PreToolUse', readArgs('c'))));
  testAttempt(send, 'd'); testAttempt(send, 'e');
  assert.deepEqual(send('PreToolUse', readArgs('f', 'npm test')), {});
  const other = {session_id: 'independent'};
  testAttempt(send, 'd', failure, other); testAttempt(send, 'e', failure, other);
  assert.ok(denied(send('PreToolUse', {...readArgs('f', 'npm test'), ...other})));
});

test('Claude retry protection requires a reported exit code and resets on a new prompt', (t) => {
  const {db, root} = setup(t, retryPolicy);
  const call = (hook_event_name, extras) => processHook(db, {cwd: root, hook_event_name, session_id: 's', ...extras}, '', 'claude-code');
  for (const error of ['test failed', 'Exit code 1\ntest failed']) {
    call('UserPromptSubmit', {prompt: 'test'});
    for (const id of ['a', 'b']) {
      const args = readArgs(id, 'pytest');
      assert.deepEqual(call('PreToolUse', args), {});
      call('PostToolUseFailure', {...args, error});
    }
    assert.equal(denied(call('PreToolUse', readArgs('c', 'pytest'))), error.startsWith('Exit code'));
  }
  call('UserPromptSubmit', {prompt: 'try again'});
  assert.deepEqual(call('PreToolUse', readArgs('d', 'pytest')), {});
});

