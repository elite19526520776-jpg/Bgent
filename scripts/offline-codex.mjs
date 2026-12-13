import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { ManagedCodex } from '../core/app-server.mjs';
import { git, gitBinary, locate } from '../core/git.mjs';
import { configureHooks, makeHandler, supportedEvents } from '../core/hooks-config.mjs';
import { openStore, put, savePolicy, snapshot } from '../core/store.mjs';
import { makeCheckpoint } from '../core/workspace.mjs';

const executable = locate('codex');
if (!executable) throw Error('Codex is required on PATH.');
const review = process.argv[2] === '--review-fixture';
const toolsFixture = review && process.argv.includes('--tool-fixture');
const root = review ? resolve('work/codex-hook-fixture') : mkdtempSync(join(tmpdir(), 'bgent-offline-codex-'));
const repo = join(root, 'repository');
const home = join(root, 'codex home');
const dbFile = join(root, 'guard.sqlite3');
mkdirSync(repo, {recursive: true});
mkdirSync(home, {recursive: true});
git(repo, ['init']);
const db = openStore(dbFile);
let requests = 0;
const receivedModels = [];
let slow = false;
let enteredResponse;
const server = createServer(async (request, response) => {
  if (request.method !== 'POST' || !request.url.endsWith('/responses')) {
    request.resume(); response.writeHead(404).end(); return;
  }
  const sequence = ++requests;
  const id = 'resp-' + sequence;
  const text = 'Local offline fixture completed.';
  const item = {type: 'message', role: 'assistant', id: 'msg-' + sequence, content: [{type: 'output_text', text}]};
  const events = [
    {type: 'response.created', response: {id}},
    {type: 'response.output_item.added', item: {...item, content: []}},
    {type: 'response.output_text.delta', delta: text},
    {type: 'response.output_item.done', item},
    {type: 'response.completed', response: {id, usage: {input_tokens: 9,
      input_tokens_details: {cached_tokens: 3}, output_tokens: 4, output_tokens_details: {reasoning_tokens: 1}, total_tokens: 13}}},
  ];
  if (toolsFixture && sequence <= 3) {
    let raw = '';
    for await (const chunk of request) {
      raw += chunk.toString('utf8');
      if (raw.length > 2_000_000) { response.writeHead(413).end(); return; }
    }
    let functions;
    try { functions = JSON.parse(raw)?.tools ?? []; }
    catch { response.writeHead(400).end(); return; }
    const bash = functions.find((tool) => ['shell_command', 'exec_command'].includes(tool.name));
    if (!bash) {
      console.log(JSON.stringify({availableTools: functions.map((tool) => tool.name).filter(Boolean)}));
    } else {
      const command = process.platform === 'win32' ? 'Get-Content fixture.txt' : 'cat fixture.txt';
      const args = bash.name === 'shell_command' ? {command} : {cmd: command};
      events.splice(1, 3, {type: 'response.output_item.done', item: {type: 'function_call', call_id: 'read-' + sequence,
        name: bash.name, arguments: JSON.stringify(args)}});
    }
  } else if (!review) {
    let raw = '';
    for await (const chunk of request) raw += chunk.toString('utf8');
    receivedModels.push(JSON.parse(raw).model);
  } else request.resume();
  const send = (event) => response.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
  response.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store'});
  if (slow) {
    send(events[0]);
    enteredResponse?.();
    return;
  }
  for (const event of events) send(event);
  response.end();
});
await new Promise((done) => server.listen(review ? 18132 : 0, '127.0.0.1', done));
const config = [
  'model = "gpt-5.4"', 'model_provider = "bgent_fixture"', 'approval_policy = "on-request"', 'sandbox_mode = "read-only"',
  'web_search = "disabled"', '',
  '[model_providers.bgent_fixture]', 'name = "Bgent offline fixture"',
  'base_url = "http://127.0.0.1:' + server.address().port + '/v1"', 'wire_api = "responses"', 'requires_openai_auth = false',
  'request_max_retries = 0', 'stream_max_retries = 0', '',
  ...(process.platform === 'win32' && review ? ['[windows]', 'sandbox = "unelevated"', ''] : []),
].join('\n');
const configPath = join(home, 'config.toml');
if (!review || !existsSync(configPath)) writeFileSync(configPath, config);
if (review) {
  const hookPath = join(home, 'hooks.json');
  if (!existsSync(hookPath)) {
    const identity = randomUUID();
    const handler = makeHandler(process.execPath, resolve('core/hook.mjs'), dbFile, identity, gitBinary, false);
    const events = supportedEvents('codex-cli 0.174.0-alpha.17');
    configureHooks(hookPath, [handler], events, 'install');
    savePolicy(db, {root: repo, hookId: identity});
    put(db, 'installation', {path: hookPath, handler, events, version: 'offline fixture', backup: null});
  }
  if (toolsFixture) {
    writeFileSync(join(repo, 'fixture.txt'), 'Bgent local fixture.\n');
    savePolicy(db, {root: repo, mode: 'balanced', authorizeRepeat: true, repeat: 2});
  }
  console.log(JSON.stringify({home, repo, dbFile, endpoint: 'http://127.0.0.1:' + server.address().port}));
} else {
  process.env.CODEX_HOME = home;
  for (const name of Object.keys(process.env)) {
    if (/api.?key|^chatgpt_.*token|^codex_.*token/i.test(name)) delete process.env[name];
  }
  const managed = new ManagedCodex(db);
  const waitTurn = async () => {
    const deadline = Date.now() + 20000;
    while (managed.state().active && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(managed.state().active, false);
  };
  try {
    await managed.connect(executable);
    // The localhost provider can have an empty model catalog. Supply known
    // fixture models and inspect the actual outgoing Responses request.
    managed.models = [{id: 'gpt-5.4-mini'}, {id: 'gpt-5.4'}];
    await managed.run({question: true, text: 'Translate hello to French', autoModel: true});
    await waitTurn();
    assert.deepEqual(receivedModels, ['gpt-5.4-mini']);
    assert.deepEqual(managed.state().sessions, []);
    assert.equal(managed.selection.model, 'gpt-5.4-mini');
    await managed.disconnect();
    savePolicy(db, {root: repo, mode: 'observe'});
    await makeCheckpoint(db, {root: repo, goal: 'Verify offline Codex protocol', criteria: 'Receive usage and completion'});
    await managed.connect(executable, repo);
    const id = await managed.run({text: 'Respond with the offline fixture message.'});
    await waitTurn();
    assert.equal(requests, 2);
    assert.match(managed.state().message, /offline fixture completed/);
    assert.deepEqual(managed.state().usage, {total: 13, input: 9, cached: 3, output: 4, reasoning: 1});
    assert.equal(await managed.run({text: 'Continue the offline fixture.', resume: id}), id);
    await waitTurn();
    assert.equal(requests, 3);
    assert.equal(managed.state().usage.total, 13);
    assert.equal(snapshot(db).history.length, 3);
    const streaming = new Promise((done) => {enteredResponse = done;});
    slow = true;
    await managed.run({text: 'Start a held offline response.', resume: id});
    await Promise.race([streaming, new Promise((_, reject) => {
      const timeout = setTimeout(() => reject(Error('No streaming model request received.')), 15000);
      timeout.unref();
    })]);
    await managed.interrupt();
    await waitTurn();
    const events = snapshot(db).events;
    assert.ok(events.some((event) => event.event === 'turn/completed' && event.code === 'interrupted'));
    console.log(JSON.stringify({provider: 'localhost mock SSE', verified: ['initialize', 'thread/start', 'turn/start',
      'item/agentMessage/delta', 'thread/tokenUsage/updated', 'thread/resume', 'turn/interrupt'], requests,
      cloudModelRequests: 0}));
  } finally {
    await managed.disconnect();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    db.close();
    for (let attempt = 0; attempt < 8; attempt++) {
      try { rmSync(root, {recursive: true, force: true}); break; }
      catch (error) {
        if (attempt === 7) throw error;
        await new Promise((done) => setTimeout(done, 300));
      }
    }
  }
}

