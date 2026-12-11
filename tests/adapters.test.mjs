import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {processHook} from '../core/policy.mjs';
import {openStore, readPolicy, savePolicy, snapshot} from '../core/store.mjs';
import {makeHandler} from '../core/hooks-config.mjs';
import {normalizeHook, CLAUDE_EVENTS} from '../core/agents.mjs';

test('Claude hook command uses the documented shell format and a separate explicit adapter', () => {
  const command = makeHandler('C:\\Program Files\\Bgent.exe', 'C:\\temp\\hook.mjs', 'C:\\temp\\state.db', 'x', null, true, 'win32', 'claude-code');
  assert.equal(command.shell, 'powershell');
  assert.match(command.command, /'claude-code'/);
  assert.equal(command.commandWindows, undefined);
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

