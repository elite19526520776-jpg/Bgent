import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {git} from '../core/git.mjs';
import {processHook} from '../core/policy.mjs';
import {openStore, savePolicy, snapshot, put, get} from '../core/store.mjs';
import {makeCheckpoint} from '../core/workspace.mjs';
import {grantTestException} from '../core/patch-guard.mjs';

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
  const {send, db, root} = setup(t, {failures: 2});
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
});

