import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { processHook } from '../core/policy.mjs';
import { buildEfficiencyReport, codexUsage } from '../core/report.mjs';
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

test('hook model, optional legacy assumption and export stay consistent', t => {
  const {db, dispatch} = fixture(t);
  const token_usage = {input_tokens: 19, cached_input_tokens: 11, output_tokens: 4, total_tokens: 23};
  for (const model of ['gpt-6.2-sol', undefined, 'private-deployment']) {
    dispatch('PostModelRequest', {model, token_usage});
  }
  const {tasks, events} = snapshot(db);
  assert.doesNotMatch(JSON.stringify(events), /private-deployment/);
  const usage = () => codexUsage(db, tasks).turns[tasks[0].id].usage;
  const original = usage().apiCost;
  assert.equal(original.usd, 0.0002855);
  assert.deepEqual([original.priced, original.assumed, original.unsupported], [2, 1, 1]);
  assert.deepEqual(buildEfficiencyReport(db).apiCostEstimate.hook, original);
  put(db, 'pricing-model', '');
  assert.equal(usage().apiCost.usd, 0.0000571);
  assert.equal(usage().total, 69);
  assert.equal(buildEfficiencyReport(db).apiCostEstimate.fallback, null);
});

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

test('late usage and tool receipts count without reopening a stopped or interrupted turn', t => {
  const {db, dispatch} = fixture(t);
  for (const turn_id of ['Stop', 'Interrupt']) {
    dispatch(turn_id, {turn_id});
    const stopped = snapshot(db).tasks[0];
    dispatch('PostModelRequest', {turn_id, token_usage: {total_tokens: 35}, status: 'completed'});
    dispatch('PostToolUse', {turn_id, tool_name: 'Bash', tool_response: {exit_code: 1, output: 'failed'}});
    const task = snapshot(db).tasks[0];
    assert.equal(task.event, turn_id);
    assert.equal(task.at, stopped.at);
    assert.equal(task.tokens, 35);
    assert.equal(task.failures, 1);
    assert.equal(task.status, undefined);
    const legacy = {...task, event: 'PostModelRequest'};
    assert.equal(codexUsage(db, [legacy]).turns[task.id].end.event, turn_id);
  }
});

test('today uses local midnight and retained Codex receipts, while turn totals cross midnight', t => {
  const {db, dispatch} = fixture(t);
  const now = new Date(2026, 5, 10, 13).getTime();
  const midnight = new Date(2026, 5, 10).getTime();
  function model(at, token_usage, session_id = 'a') {
    dispatch('PostModelRequest', {session_id, token_usage});
    db.prepare('UPDATE events SET at=? WHERE id=(SELECT max(id) FROM events)').run(at);
  }
  model(midnight - 1, {total_tokens: 4});
  model(midnight, {total_tokens: 15, input_tokens: 12, cached_input_tokens: 9, output_tokens: 3});
  model(midnight + 1, {total_tokens: 0, input_tokens: 0, cached_input_tokens: 0}, 'b');
  model(midnight + 2, {input_tokens: 7}, 'b');
  model(midnight + 3, {cached_input_tokens: 5}, 'b');
  model(midnight + 4, null, 'b');
  model(now + 1, {total_tokens: 100}, 'c');
  const [, b, a] = snapshot(db).tasks;
  a.firstSeen = midnight - 1;
  b.firstSeen = midnight;
  const data = codexUsage(db, [a,b], now);
  assert.equal(data.turns[a.id].usage.total, 19);
  assert.equal(data.turns[b.id].usage.total, 0);
  assert.equal(data.today.total, 15);
  assert.equal(data.today.measured, 2);
  assert.equal(data.today.unreported, 3);
  assert.equal(data.today.paired, 2);
  assert.equal(data.today.uncached, 3);
  assert.equal(data.today.output, 3);
  assert.equal(data.today.fieldsObserved.output, 1);
  assert.equal(codexUsage(db, [], midnight - 1).today.uncached, null);
  assert.equal(codexUsage(db, [], new Date(2026, 5, 11, 1).getTime()).today.total, null);
});

test('late receipts preserve task order and never resurrect an evicted terminal turn', t => {
  const {db, dispatch} = fixture(t);
  dispatch('Stop');
  const original = snapshot(db).tasks[0];
  put(db, 'codex-tasks', [{...original, firstSeen: undefined, event: 'PostModelRequest', status: 'completed'}]);
  dispatch('UserPromptSubmit', {turn_id: 'new'});
  dispatch('Interrupt');
  dispatch('PostModelRequest', {token_usage: {total_tokens: 17}});
  const [latest, prior] = snapshot(db).tasks;
  assert.equal(latest.event, 'UserPromptSubmit');
  assert.equal(prior.at, snapshot(db).events.find(row => row.event === 'Stop').at);
  assert.equal(prior.status, undefined);
  assert.equal(prior.event, 'Stop');
  assert.equal(prior.tokens, 17);
  assert.equal(codexUsage(db, [prior]).turns[prior.id].end.event, 'Stop');
  for (let i = 0; i < 12; i++) dispatch('UserPromptSubmit', {turn_id: String(i)});
  const before = snapshot(db).tasks;
  dispatch('PostModelRequest', {token_usage: {total_tokens: 6}});
  assert.deepEqual(snapshot(db).tasks, before);
  assert.equal(codexUsage(db, before).today.total, 23);
});

test('daily monitoring excludes managed model receipts even after thread list rotation', t => {
  const {db, dispatch} = fixture(t);
  put(db, 'managed-threads', [{id: 'managed'}]);
  dispatch('PostModelRequest', {session_id: 'managed', token_usage: {total_tokens: 34}});
  dispatch('PostModelRequest', {token_usage: {total_tokens: 5}});
  put(db, 'managed-threads', []);
  const tasks = snapshot(db).tasks;
  assert.equal(tasks.length, 1);
  assert.equal(codexUsage(db, tasks).today.total, 5);
});
