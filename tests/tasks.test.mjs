import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { processHook } from '../core/policy.mjs';
import { get, openStore, put, readPolicy, restoreFolder, savePolicy, snapshot, transaction, useTaskMonitor } from '../core/store.mjs';
import { makeCheckpoint } from '../core/workspace.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

function fixture(t) {
  const db = openStore(':memory:');
  t.after(() => db.close());
  savePolicy(db, {hookId: 'monitor', mode: 'strict', authorizeScope: true,
    authorizeRepeat: true, authorizeTestIntegrity: true, repeat: 2});
  put(db, 'installation', {tasks: true});
  const dispatch = (event, data = {}, id = 'monitor') => processHook(db, {
    hook_event_name: event, session_id: 'private-session', turn_id: 'turn-1',
    cwd: join(tmpdir(), 'unavailable-private-folder'), ...data,
  }, id);
  return {db, dispatch};
}

test('upgrade preserves the old checkpoint and handler while detaching file supervision', async t => {
  const {db, dispatch} = fixture(t);
  const root = mkdtempSync(join(tmpdir(), 'bgent-legacy-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  writeFileSync(join(root, 'file.txt'), 'original');
  savePolicy(db, {root, allowed: ['file.txt']});
  put(db, 'watch', true);
  put(db, 'installation', {path: 'legacy', handler: {command: 'previous'}});
  await makeCheckpoint(db, {root, goal: 'Original', criteria: 'Keep', includeRecovery: true});
  const before = get(db, 'checkpoint');
  const recovery = get(db, 'recovery');
  dispatch('UserPromptSubmit');
  assert.equal(snapshot(db).events.some(row => row.source === 'hook'), false);
  transaction(db, () => useTaskMonitor(db));
  const after = snapshot(db);
  assert.equal(after.policy.root, '');
  assert.equal(after.checkpoint, null);
  assert.equal(after.watch, false);
  assert.equal(after.savedFolder, before.root);
  assert.equal(get(db, 'installation').handler.command, 'previous');
  assert.equal(readPolicy(db).hookId, 'monitor');
  dispatch('UserPromptSubmit');
  assert.equal(snapshot(db).tasks.length, 1);
  assert.equal(restoreFolder(db), true);
  assert.deepEqual(get(db, 'checkpoint'), before);
  assert.deepEqual(get(db, 'recovery'), recovery);
  assert.deepEqual(snapshot(db).policy.allowed, ['file.txt']);
  assert.equal(snapshot(db).watch, true);
  assert.equal(snapshot(db).policy.authorizeTestIntegrity, false);
});

test('task monitoring needs an explicit user installation and honors pause, removal and agent identity', t => {
  const {db, dispatch} = fixture(t);
  put(db, 'installation', {path: 'legacy'});
  dispatch('UserPromptSubmit');
  put(db, 'installation', {tasks: true});
  dispatch('UserPromptSubmit', {}, 'old-handler');
  dispatch('UserPromptSubmit', {}, '');
  processHook(db, {hook_event_name: 'UserPromptSubmit', session_id: 'other', cwd: tmpdir()}, 'monitor', 'claude-code');
  assert.equal(snapshot(db).listener, null);
  savePolicy(db, {paused: true});
  dispatch('UserPromptSubmit');
  savePolicy(db, {paused: false, hookId: ''});
  dispatch('PreToolUse');
  assert.equal(snapshot(db).listener, null);
  assert.deepEqual(snapshot(db).tasks, []);
  assert.deepEqual(snapshot(db).events, []);
});

test('user hooks separate interleaved turns and count reported usage with no selected root', t => {
  const {db, dispatch} = fixture(t);
  const other = {session_id: 'second', cwd: join(tmpdir(), 'other')};
  dispatch('SessionStart', {turn_id: undefined});
  assert.equal(snapshot(db).tasks.length, 0);
  dispatch('UserPromptSubmit', {prompt: 'private-prompt'});
  dispatch('UserPromptSubmit', other);
  dispatch('PostModelRequest', {token_usage: {total_tokens: 13}});
  dispatch('PostModelRequest', {...other, token_usage: {total_tokens: 7}});
  dispatch('PostModelRequest', {token_usage: null, status: 'failed'});
  dispatch('PostModelRequest', {token_usage: {total_tokens: 17}});
  dispatch('Interrupt', other);
  dispatch('Stop');
  dispatch('UserPromptSubmit', {turn_id: 'turn-2'});
  const state = snapshot(db);
  assert.equal(state.policy.root, '');
  assert.equal(state.checkpoint, null);
  assert.equal(state.watch, false);
  assert.deepEqual(state.tasks.map(item => [item.event, item.tokens, item.missingUsage, item.failures]),
    [['UserPromptSubmit', null, 0, 0], ['Stop', 30, 1, 1], ['Interrupt', 7, 0, 0]]);
  assert.doesNotMatch(JSON.stringify(state), /private-/);
});

test('rootless task monitor counts distinct tool receipts and stays advisory even under strict rules', t => {
  const {db, dispatch} = fixture(t);
  const tool = {tool_name: 'apply_patch', tool_input: {command: '*** Begin Patch\n*** Delete File: private.test.ts\n*** End Patch'}};
  for (const tool_use_id of ['1', '1', '2']) {
    assert.deepEqual(dispatch('PreToolUse', {...tool, tool_use_id}), {});
    dispatch('PostToolUse', {...tool, tool_use_id, tool_response: {exit_code: 1, output: 'private error'}});
  }
  const state = snapshot(db);
  assert.equal(state.tasks[0].tools, 2);
  assert.equal(state.tasks[0].failures, 2);
  assert.equal(state.tasks[0].repeats, 1);
  assert.equal(state.events.length, 4);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM events').all()), /private|Begin Patch/);
  for (let i = 0; i < 16; i++) dispatch('UserPromptSubmit', {turn_id: String(i)});
  assert.equal(snapshot(db).tasks.length, 12);
});

test('project permissions apply only inside the chosen folder during task monitoring', t => {
  const {db, dispatch} = fixture(t);
  savePolicy(db, {root: process.cwd(), forbidden: ['private.txt']});
  const tool = {tool_name: 'apply_patch', tool_input: {command: '*** Begin Patch\n*** Delete File: private.txt\n*** End Patch'}};
  assert.deepEqual(dispatch('PreToolUse', tool), {});
  const response = dispatch('PreToolUse', {...tool, cwd: process.cwd(), turn_id: 'inside'});
  assert.equal(response.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(snapshot(db).tasks.length, 2);
});
