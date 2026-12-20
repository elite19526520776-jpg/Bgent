import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {processHook} from '../core/policy.mjs';
import {openStore, put, readPolicy, savePolicy, snapshot} from '../core/store.mjs';
import {configureHooks, installationHealthy, makeHandler} from '../core/hooks-config.mjs';
import {normalizeHook, CLAUDE_EVENTS, ANTIGRAVITY_EVENTS} from '../core/agents.mjs';

test('Claude hook command uses the documented shell format and a separate explicit adapter', () => {
  const command = makeHandler('C:\\Program Files\\Bgent.exe', 'C:\\temp\\hook.mjs', 'C:\\temp\\state.db', 'x', null, true, 'win32', 'claude-code');
  assert.equal(command.shell, 'powershell');
  assert.match(command.command, /'claude-code'/);
  assert.equal(command.commandWindows, undefined);
  assert.ok(command.command.endsWith("'x' '-' 'claude-code'"));
  assert.ok(CLAUDE_EVENTS.includes('PostToolUseFailure'));
});

test('Claude isolated hook identity supplies prompt windows, verified reads and scoped file edits', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bgent-claude-'));
  const db = openStore(join(root, 'guard.sqlite3'));
  t.after(() => { db.close(); rmSync(root, {recursive: true, force: true}); });
  const filename = join(root, 'main.js');
  writeFileSync(filename, 'source\n');
  savePolicy(db, {root, mode: 'strict', repeat: 2, authorizeRepeat: true, authorizeScope: true, forbidden: ['package.json'],
    claudeHookId: 'claude', hookId: 'codex'});
  const call = (name, values, id = 'claude') => processHook(db, {
    hook_event_name: name, session_id: 'shared', cwd: root, ...values,
  }, id, 'claude-code');
  assert.deepEqual(call('UserPromptSubmit', {prompt: 'local task'}, 'codex'), {});
  assert.equal(snapshot(db).events.length, 0);
  call('UserPromptSubmit', {prompt: 'local task'});
  for (const id of ['1', '2']) {
    const input = {tool_name: 'Read', tool_use_id: id, tool_input: {file_path: filename}};
    assert.deepEqual(call('PreToolUse', input), {});
    call('PostToolUse', {...input, tool_response: {type: 'text', file: {filePath: filename, content: 'source\n', numLines: 1, startLine: 1, totalLines: 1}}});
  }
  const read = call('PreToolUse', {tool_name: 'Read', tool_use_id: '3', tool_input: {file_path: filename}});
  assert.equal(read.hookSpecificOutput?.permissionDecision, 'deny');
  const edit = call('PreToolUse', {tool_name: 'Write', tool_use_id: 'w', tool_input: {file_path: join(root, 'package.json'), content: '{}'}});
  assert.equal(edit.hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal(readPolicy(db).claudeHookId, 'claude');
  assert.equal(snapshot(db).events[0].details.agent, 'claude-code');
  call('UserPromptSubmit', {prompt: 'a fresh prompt'});
  assert.deepEqual(call('PreToolUse', {tool_name: 'Read', tool_use_id: 'r', tool_input: {file_path: filename}}), {});
});

test('Claude failure adapters keep errors distinct from cancellations', () => {
  const input = {hook_event_name: 'PostToolUseFailure', tool_name: 'PowerShell', tool_input: {command: 'npm test'}};
  assert.equal(normalizeHook({...input, error: 'Exit code 3\nfailed'}, 'claude-code').tool_response.exit_code, 3);
  assert.equal(normalizeHook({...input, is_interrupt: true}, 'claude-code').tool_response, undefined);
  assert.equal(normalizeHook(input, 'unknown'), null);
});

test('user monitors isolate providers, prompts, repeated calls, failures and background work', t => {
  const db = openStore(':memory:');
  t.after(() => db.close());
  savePolicy(db, {root: process.cwd(), mode: 'strict', authorizeScope: true, forbidden: ['package.json'],
    claudeHookId: 'cid', antigravityHookId: 'gid', repeat: 2});
  put(db, 'claude-installation', {tasks: true});
  put(db, 'antigravity-installation', {tasks: true});
  const claude = (hook_event_name, data) => processHook(db, {session_id: 'shared-private', hook_event_name,
    cwd: process.cwd(), ...data}, 'cid', 'claude-code');
  const ag = (hookEventName, data, id = 'gid') => processHook(db, {conversationId: 'shared-private', cwd: '',
    hookEventName, lastUserInput: 'Translate private-message', modelName: 'gemini-3.6-flash-medium', ...data}, id, 'antigravity');
  ag('PreInvocation', {}, 'cid');
  assert.equal(snapshot(db).events.length, 0);
  claude('UserPromptSubmit', {prompt: 'Debug private-message'});
  const call = {tool_name: 'Write', tool_input: {file_path: join(process.cwd(), 'package.json'), content: 'private-data'}};
  assert.deepEqual(claude('PreToolUse', call), {});
  claude('PostToolUseFailure', {...call, error: 'private-error'});
  ag('PreInvocation');
  ag('PostInvocation');
  for (const id of ['one', 'one', 'two']) {
    const toolCall = {id, name: 'run_command', args: {command: 'private-command'}};
    assert.deepEqual(ag('PreToolUse', {toolCall}), {});
    ag('PostToolUse', {toolCall, error: id === 'two' ? 'private-error' : '', result: 'private-output'});
  }
  ag('Stop', {fullyIdle: false});
  assert.equal(snapshot(db).gravityTasks[0].event, 'Background');
  ag('Stop', {fullyIdle: true});
  ag('PostToolUse', {toolCall: {id: 'late', name: 'edit_file', args: {Path: 'private-data'}}});
  claude('Stop');
  claude('UserPromptSubmit', {prompt: 'another private-message'});
  ag('PreInvocation');
  ag('Stop', {terminationReason: 'USER_CANCELED'});
  const view = snapshot(db);
  assert.deepEqual(view.claudeTasks.map(row => [row.event, row.tools, row.failures]), [['UserPromptSubmit',0,0],['Stop',1,1]]);
  assert.deepEqual(view.gravityTasks.map(row => [row.event, row.tools, row.repeats, row.failures, row.requests]),
    [['Interrupt',0,0,0,0],['Stop',2,1,1,1]]);
  assert.equal(view.gravityTasks[1].lastModel, 'gemini-3.6-flash-medium');
  assert.equal(view.gravityTasks[1].tier, 'simple');
  assert.equal(view.tasks.length, 0);
  assert.doesNotMatch(JSON.stringify(view), /private-|antigravityHookId|claudeHookId/);
  savePolicy(db, {paused: true});
  ag('PreInvocation');
  claude('UserPromptSubmit');
  assert.equal(snapshot(db).events.length, view.events.length);
});

test('Antigravity named hooks use the native shell, preserve other entries and protect customizations', t => {
  const root = mkdtempSync(join(tmpdir(), 'bgent-ag-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const path = join(root, 'hooks.json');
  const original = {linter:{enabled:false, PostToolUse:[]}};
  writeFileSync(path, JSON.stringify(original));
  const handler = makeHandler('C:\\Program Files\\Bgent.exe', 'hook.mjs', 'db', 'id', null, true, 'win32', 'antigravity');
  assert.match(handler.command, /^set "ELECTRON_RUN_AS_NODE=1" && "C:/);
  assert.equal(handler.commandWindows, undefined);
  const change = action => configureHooks(path, [handler], ANTIGRAVITY_EVENTS, action, undefined, [], 'antigravity');
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  const config = {path, handler, agent: 'antigravity'};
  const {backup} = change('install');
  assert.deepEqual(JSON.parse(readFileSync(backup, 'utf8')), original);
  assert.equal(installationHealthy(config), true);
  assert.equal(change('install').changed, false);
  assert.deepEqual(read().Bgent.PreToolUse[0].hooks, [handler]);
  assert.deepEqual(read().Bgent.PostInvocation, [handler]);
  change('remove');
  assert.deepEqual(read(), original);
  writeFileSync(path, JSON.stringify({...original, Bgent: {custom: true}}));
  assert.throws(() => change('install'), /customized/);
  assert.throws(() => change('remove'), /customized/);
  assert.equal(read().Bgent.custom, true);
});

