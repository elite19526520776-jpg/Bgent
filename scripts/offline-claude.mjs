import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { CLAUDE_EVENTS } from '../core/agents.mjs';
import { runClient } from '../core/client-question.mjs';
import { configureHooks, makeHandler } from '../core/hooks-config.mjs';
import { git, gitBinary, locate } from '../core/git.mjs';
import { openStore, put, savePolicy, snapshot } from '../core/store.mjs';

const cli = process.argv[2] ? resolve(process.argv[2]) : locate('claude');
if (!cli) throw Error('Provide the path to the native Claude Code executable.');
const base = mkdtempSync(join(tmpdir(), 'bgent-claude-offline-'));
const root = join(base, 'repo');
const home = join(base, 'home');
const database = join(base, 'guard.sqlite3');
const filename = join(root, 'fixture.txt');
const protectedFile = filename;
mkdirSync(root);
mkdirSync(home);
git(root, ['init']);
writeFileSync(protectedFile, 'preserve this fixture\n');
const db = openStore(database);
const identity = 'offline-claude-integration';
savePolicy(db, {root, mode: 'strict', authorizeRepeat: true, authorizeScope: true,
  forbidden: ['fixture.txt'], repeat: 2, claudeHookId: identity});
const config = join(base, 'fixture-settings.json');
const handler = makeHandler(process.execPath, resolve('core/hook.mjs'), database, identity, gitBinary, false, process.platform, 'claude-code');
configureHooks(config, [handler], CLAUDE_EVENTS, 'install');
put(db, 'claude-installation', {path: config, handler, events: CLAUDE_EVENTS});
let requests = 0;
const model = 'claude-haiku-4-5';
const server = createServer((request, response) => {
  request.resume();
  if (request.method !== 'POST' || !/\/v1\/messages(?:\?|$)/.test(request.url)) {
    response.writeHead(404).end();
    return;
  }
  const sequence = ++requests;
  const call = sequence <= 2;
  const block = call ? {type: 'tool_use', id: 'toolu_local_' + sequence, name: sequence === 1 ? 'Read' : 'Write', input: {}}
    : {type: 'text', text: ''};
  const delta = call ? {type: 'input_json_delta', partial_json: JSON.stringify(sequence === 1 ? {file_path: filename}
    : {file_path: protectedFile, content: 'this proposed edit must be denied\n'})}
    : {type: 'text_delta', text: 'Local Claude fixture complete.'};
  const events = [
    {type: 'message_start', message: {id: 'msg_fixture_' + sequence, type: 'message', role: 'assistant',
      model, content: [], stop_reason: null, stop_sequence: null, usage: {input_tokens: 10, output_tokens: 1}}},
    {type: 'content_block_start', index: 0, content_block: block},
    {type: 'content_block_delta', index: 0, delta},
    {type: 'content_block_stop', index: 0},
    {type: 'message_delta', delta: {stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null}, usage: {output_tokens: 4}},
    {type: 'message_stop'},
  ];
  response.writeHead(200, {'Content-Type': 'text/event-stream'});
  for (const item of events) response.write('event: ' + item.type + '\ndata: ' + JSON.stringify(item) + '\n\n');
  response.end();
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const env = {...process.env};
for (const name of Object.keys(env)) if (/^(?:ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR|CLAUDECODE)/i.test(name)) delete env[name];
Object.assign(env, {
  CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + server.address().port, ANTHROPIC_AUTH_TOKEN: 'local-fixture-only',
});
const run = promisify(execFile);
try {
  const result = await run(cli, ['--print', '--output-format', 'json', '--model', model, '--permission-mode', 'default',
    '--settings', config, '--setting-sources', 'user', '--allowedTools', 'Read', 'Write', '--',
    'Read the provided local test file when necessary.'], {cwd: root, env, windowsHide: true, timeout: 30000, maxBuffer: 32000});
  const line = JSON.parse(result.stdout.trim());
  assert.match(line.result, /Local Claude fixture complete/);
  const view = snapshot(db);
  const rows = view.events.filter((row) => row.source === 'hook');
  assert.equal(requests, 3);
  assert.ok(rows.some((row) => row.event === 'SessionStart'), 'No official session event');
  assert.ok(rows.some((row) => row.event === 'PreToolUse'), 'No official pre-tool event');
  assert.ok(rows.some((row) => row.event === 'PostToolUse'), 'No official post-tool event');
  assert.ok(rows.some((row) => row.code === 'read-ok'), 'No verified read receipt');
  assert.ok(rows.some((row) => row.code === 'blocked-scope'),
    'No scope denial. Events: ' + rows.map((row) => row.event + ':' + row.code).join(', '));
  assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve this fixture\n');
  const userSettings = join(home, 'settings.json');
  configureHooks(userSettings, [handler], CLAUDE_EVENTS, 'install');
  put(db, 'claude-installation', {path: userSettings, handler, events: CLAUDE_EVENTS, tasks: true});
  const question = await runClient(cli, 'claude-code', 'haiku', 'Reply in a sentence.', new AbortController().signal, env);
  assert.match(question.answer, /Local Claude fixture complete/);
  assert.equal(requests, 4);
  assert.equal(question.output, 4);
  assert.equal(snapshot(db).claudeTasks[0]?.event, 'Stop');
  console.log(JSON.stringify({transport: 'installed Claude Code with local fixture', modelRequests: requests, cloudModelRequests: 0,
    received: [...new Set(rows.map((row) => row.event))], scopeDenials: rows.filter((row) => row.code === 'blocked-scope').length}));
} finally {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  db.close();
  rmSync(base, {recursive: true, force: true, maxRetries: 4, retryDelay: 150});
}

