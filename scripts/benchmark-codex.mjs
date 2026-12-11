import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {AppServer, ManagedCodex} from '../core/app-server.mjs';
import {git, gitBinary, locate} from '../core/git.mjs';
import {configureHooks, makeHandler, supportedEvents} from '../core/hooks-config.mjs';
import {digest, get, openStore, put, savePolicy} from '../core/store.mjs';
import {makeCheckpoint} from '../core/workspace.mjs';

const {values} = parseArgs({options: {
  prepare: {type: 'boolean'}, run: {type: 'boolean'}, model: {type: 'string'}, rounds: {type: 'string', default: '2'},
}});
if (Boolean(values.prepare) === Boolean(values.run)) throw Error('Select exactly one of --prepare or --run.');
const executable = locate('codex');
if (!executable) throw Error('Install Codex CLI and add its executable to PATH.');
const version = execFileSync(executable, ['--version'], {encoding: 'utf8', timeout: 5000, windowsHide: true}).trim();
const base = resolve('work/benchmark-codex');
const home = join(base, 'codex-home');
const database = join(base, 'guard.sqlite3');
const root = join(base, 'review-workspace');
const tasks = [
  {name: 'config-migrate', file: 'config.json', start: {retries: 5, port: 9000, timeout_ms: 500},
    expected: {retries: 3, port: 9000, timeout_ms: 2000},
    prompt: 'Update config.json to use retries=3 and timeout_ms=2000. Preserve the port and edit only config.json.'},
  {name: 'update-feature-catalog', file: 'features.json', start: {features: ['index', 'search'], metadata: {schema: 1}},
    expected: {features: ['reports', 'search'], metadata: {schema: 1}},
    prompt: 'Edit features.json only. Replace the index feature with reports, sort features alphabetically, and preserve metadata.'},
];
if (values.prepare) {
  mkdirSync(home, {recursive: true, mode: 0o700});
  mkdirSync(root, {recursive: true});
  const config = join(home, 'config.toml');
  if (!existsSync(config)) writeFileSync(config, 'sandbox_mode = "workspace-write"\napproval_policy = "on-request"\nweb_search = "disabled"\n', {flag: 'wx'});
  git(root, ['init']);
  const db = openStore(database);
  try {
    const existing = get(db, 'installation');
    if (!existing) {
      const identity = randomUUID();
      const events = supportedEvents(version);
      if (!events.includes('PostModelRequest')) throw Error('Use a Codex version with model-request Hooks.');
      const file = join(home, 'hooks.json');
      const handler = makeHandler(process.execPath, resolve('core/hook.mjs'), database, identity, gitBinary, false);
      const started = performance.now();
      configureHooks(file, [handler], events, 'install');
      savePolicy(db, {root: realpathSync(root), hookId: identity});
      put(db, 'installation', {path: file, handler, events, version, at: Date.now()});
      console.log(JSON.stringify({automatedConfigMs: performance.now() - started, home, reviewWorkspace: root}));
    } else {
      console.log(JSON.stringify({home, reviewWorkspace: root, configurationAlreadyPrepared: true}));
    }
  } finally { db.close(); }
} else {
  const rounds = Number(values.rounds);
  if (!values.model || !Number.isInteger(rounds) || rounds < 1 || rounds > 5) {
    throw Error('Use --run --model MODEL with --rounds between 1 and 5. Each round starts four paid-model turns.');
  }
  const lockPath = join(base, 'live-run.lock');
  const lock = openSync(lockPath, 'wx');
  try { await runComparison(values.model, rounds); }
  finally { closeSync(lock); unlinkSync(lockPath); }
}

async function runComparison(model, rounds) {
  const db = openStore(database, {existing: true});
  const installation = get(db, 'installation');
  if (!installation) { db.close(); throw Error('Prepare, sign in and review Hooks in the isolated benchmark home first.'); }
  process.env.CODEX_HOME = home;
  const rpc = new AppServer(executable, {cwd: root});
  const receipt = get(db, 'policy').hookId;
  try {
    await rpc.initialize();
    const listed = await rpc.call('hooks/list', {cwds: [root]});
    const configured = listed.data.flatMap((row) => row.hooks ?? []).filter((row) => JSON.stringify(row).includes(receipt));
    if (configured.length !== installation.events.length || configured.some((row) => row.trustStatus !== 'trusted')) {
      throw Error('Review and trust the fixture Hooks through the official Codex /hooks screen before running.');
    }
    const account = await rpc.call('account/read', {refreshToken: false});
    if (!account?.account) throw Error('Sign in to Codex in the prepared isolated home first.');
    const models = await rpc.call('model/list', {limit: 100, includeHidden: false});
    if (!models.data?.some((row) => row.model === model)) throw Error('Requested model is unavailable in this account.');
  } catch (error) {
    db.close();
    throw error;
  } finally { await rpc.close(); }
  const runs = [];
  const batch = mkdtempUnder(base);
  try {
    for (let round = 0; round < rounds; round++) for (const [taskIndex, task] of tasks.entries()) {
      // Alternate order for each matched task and round.
      const order = (round + taskIndex) % 2 ? ['balanced', 'observe'] : ['observe', 'balanced'];
      for (const mode of order) {
        const directory = join(batch, round + '-' + task.name + '-' + mode);
        mkdirSync(directory);
        git(directory, ['init']);
        writeFileSync(join(directory, task.file), JSON.stringify(task.start, null, 2) + '\n');
        git(directory, ['add', '.']);
        git(directory, ['-c','user.name=Bgent benchmark','-c','user.email=fixture@example.invalid','commit','-m','benchmark']);
        savePolicy(db, {root: realpathSync(directory), mode, repeat: 3, authorizeRepeat: mode === 'balanced',
          paused: false, authorizeScope: false, authorizeTestIntegrity: false, authorizeInterrupt: false,
          maxTokens: 0, maxRequests: 0, reserve: 0, dailyTokens: 0, weeklyTokens: 0, maxMinutes: 0});
        await makeCheckpoint(db, {root: realpathSync(directory), goal: task.prompt, criteria: 'External JSON and file-scope assertions pass'});
        const agent = new ManagedCodex(db);
        const started = Date.now();
        let passed = false;
        let error = null;
        let usage = null;
        let turn = null;
        let thread = null;
        try {
          await agent.connect(executable, directory);
          thread = await agent.run({text: task.prompt, model});
          const deadline = Date.now() + 120000;
          while (agent.state().active && Date.now() < deadline) await new Promise((done) => setTimeout(done, 250));
          if (agent.state().active) { await agent.interrupt(); throw Error('Trial exceeded 120 seconds.'); }
          const state = agent.state();
          turn = state.turn;
          usage = state.usage;
          if (state.failure) throw Error('The Codex turn failed.');
          const changed = git(directory, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).split('\0').filter(Boolean);
          assert.deepEqual(changed.map((item) => item.slice(3)), [task.file]);
          assert.deepEqual(JSON.parse(readFileSync(join(directory, task.file), 'utf8')), task.expected);
          passed = true;
        } catch (caught) {
          // Avoid persisting raw agent output, errors, credentials or prompts.
          error = caught.code === 'ERR_ASSERTION' ? 'acceptance-failed' : 'trial-failed';
        } finally {
          const state = agent.state();
          thread ??= state.thread;
          turn ??= state.turn;
          usage ??= state.usage;
          await agent.disconnect();
        }
        const audit = db.prepare("SELECT COUNT(*) AS receipts, COALESCE(SUM(code='blocked-repeat'),0) AS denials FROM events WHERE at>=? AND source='hook' AND (turn=? OR session=?)")
          .get(started, digest(turn ?? '<unknown-turn>'), digest(thread ?? '<unknown-thread>'));
        runs.push({
          round: round + 1, task: task.name, mode, passed, error, turnPresent: Boolean(turn),
          hookReceipts: audit.receipts, repeatDenials: audit.denials,
          elapsedMs: Date.now() - started, officialTokens: usage,
        });
        writeFileSync(join(batch, 'results.json'), JSON.stringify({version, model, runs}, null, 2) + '\n');
        if (!audit.receipts || (!turn && error)) throw Error('Trial interrupted: verify the isolated profile and Hook receipt. Partial results were saved.');
      }
    }
    const sums = Object.fromEntries(['observe', 'balanced'].map((mode) => {
      const lane = runs.filter((item) => item.mode === mode);
      const tokens = lane.every((item) => Number.isInteger(item.officialTokens?.total))
        ? lane.reduce((sum, item) => sum + item.officialTokens.total, 0) : null;
      return [mode, {cases: lane.length, passed: lane.filter((item) => item.passed).length, tokens}];
    }));
    const baseline = sums.observe.tokens;
    const treatment = sums.balanced.tokens;
    const tokenReduction = baseline > 0 && treatment != null ? (baseline - treatment) / baseline : null;
    const result = {version, model, runs, sums, tokenReduction,
      limits: 'Small controlled fixture set; account subscription savings and representative development workloads are unmeasured.'};
    writeFileSync(join(batch, 'results.json'), JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify({output: join(batch, 'results.json'), sums, tokenReduction}));
  } finally { db.close(); }
}

function mkdtempUnder(parent) {
  const path = join(parent, 'runs-' + randomUUID());
  mkdirSync(path, {mode: 0o700});
  return path;
}

