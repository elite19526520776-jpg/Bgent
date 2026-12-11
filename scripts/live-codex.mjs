import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { AppServer } from '../core/app-server.mjs';
import { configureHooks, makeHandler, supportedEvents } from '../core/hooks-config.mjs';
import { gitBinary, locate } from '../core/git.mjs';
import { openStore, savePolicy } from '../core/store.mjs';

const root = mkdtempSync(join(tmpdir(), 'bgent-live-codex-'));
const home = join(root, 'codex home');
const executable = process.argv[2] ?? locate('codex');
if (!executable) throw Error('Provide the Codex executable or add it to PATH.');
mkdirSync(home);
const version = execFileSync(executable, ['--version'], {encoding: 'utf8', windowsHide: true}).trim();
const dbFile = join(root, 'guard.sqlite3');
const db = openStore(dbFile);
const identity = randomUUID();
const database = resolve(dbFile);
const handler = makeHandler(process.execPath, resolve('core/hook.mjs'), database, identity, gitBinary, false);
const eventNames = supportedEvents(version);
savePolicy(db, {root, hookId: identity});
configureHooks(join(home, 'hooks.json'), [handler], eventNames, 'install');
const env = {...process.env, CODEX_HOME: home};
for (const name of Object.keys(env)) {
  if (/api.?key|^chatgpt_.*token|^codex_.*token/i.test(name)) delete env[name];
}
const rpc = new AppServer(executable, {cwd: root, env});
try {
  await rpc.initialize();
  const hooks = await rpc.call('hooks/list', {cwds: [root]});
  assert.equal(hooks.data.length, 1);
  const found = hooks.data[0].hooks.filter((item) => JSON.stringify(item).includes(identity));
  assert.equal(found.length, eventNames.length);
  const observations = found.map((item) => ({event: item.eventName, trust: item.trustStatus}));
  const created = await rpc.call('thread/start', {cwd: root, ephemeral: true});
  assert.ok(created.thread.id);
  console.log(JSON.stringify({version, transport: 'stdio', discovered: found.length, observations,
    modelTurnsStarted: 0, openedEphemeralThread: true}, null, 2));
} finally {
  await rpc.close();
  db.close();
  for (let attempt = 0; attempt < 8; attempt++) {
    try { rmSync(root, {recursive: true, force: true}); break; }
    catch (error) {
      if (attempt === 7) throw error;
      await new Promise((done) => setTimeout(done, 350));
    }
  }
}

