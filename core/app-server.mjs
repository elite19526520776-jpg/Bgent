import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planModel } from './model-choice.mjs';
import { sameWorkspacePath } from './git.mjs';
import { digest, get, logEvent, put, readPolicy } from './store.mjs';
import { tokenCounts } from './policy.mjs';
import { ingestQuota, quotaForecast } from './quota-trend.mjs';
export { tokenCounts };

export function quotaWindows(data) {
  const pools = {...(data?.rateLimitsByLimitId ?? {})};
  if (data?.rateLimits && !Object.hasOwn(pools, data.rateLimits.limitId ?? 'codex')) {
    pools[data.rateLimits.limitId ?? 'codex'] = data.rateLimits;
  }
  return Object.entries(pools).flatMap(([key, pool]) => ['primary', 'secondary'].flatMap((kind) => {
    const window = pool?.[kind];
    if (!Number.isFinite(window?.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100) return [];
    return [{pool: pool.limitName || pool.limitId || key, poolId: pool.limitId || key, kind, used: window.usedPercent,
      minutes: window.windowDurationMins ?? null, reset: window.resetsAt ?? null}];
  }));
}

export function reserveReached(windows, reserve, now = Date.now() / 1000) {
  return reserve > 0 && windows.some((window) => (!window.reset || window.reset > now) && 100 - window.used <= reserve);
}

export class AppServer extends EventEmitter {
  #child;
  #stopped;
  #pending = new Map();
  #sequence = 0;
  #remainder = '';
  failure = '';

  constructor(executable, {cwd, env = process.env} = {}) {
    super();
    this.#child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
      cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.#child.stdout.setEncoding('utf8');
    this.#child.stdout.on('data', (chunk) => this.#receive(chunk));
    this.#child.stderr.resume();
    this.#child.stdin.on('error', () => this.#terminate('App Server pipe is closed.'));
    this.#child.once('error', (error) => this.#terminate(error.message));
    this.#child.once('close', (code) => this.#terminate('App Server exited (' + code + ').'));
    this.#stopped = new Promise((resolve) => this.#child.once('close', resolve));
  }

  #receive(chunk) {
    this.#remainder += chunk;
    let end;
    while ((end = this.#remainder.indexOf('\n')) !== -1) {
      if (end > 16 * 1024 * 1024) { this.close(); return; }
      const line = this.#remainder.slice(0, end);
      this.#remainder = this.#remainder.slice(end + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (!message || typeof message !== 'object') continue;
      if (message.method) {
        if (Object.hasOwn(message, 'id')) this.emit('request', message);
        else this.emit('notification', message);
      } else if (this.#pending.has(message.id)) {
        const pending = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        clearTimeout(pending.timeout);
        if (message.error) pending.reject(Error(String(message.error.message ?? 'Codex request failed.').slice(0, 600)));
        else pending.resolve(message.result);
      }
    }
    if (this.#remainder.length > 16 * 1024 * 1024) this.close();
  }

  #terminate(reason) {
    if (this.failure) return;
    this.failure = reason;
    for (const {timeout, reject} of this.#pending.values()) {
      clearTimeout(timeout);
      reject(Error(reason));
    }
    this.#pending.clear();
    this.emit('closed', reason);
  }

  send(message) {
    if (this.failure || !this.#child.stdin.writable) throw Error(this.failure || 'App Server disconnected.');
    this.#child.stdin.write(JSON.stringify(message) + '\n');
  }

  call(method, params, milliseconds = 12_000) {
    if (this.failure) return Promise.reject(Error(this.failure));
    const id = ++this.#sequence;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(id);
        reject(Error(method + ' timed out.'));
      }, milliseconds);
      this.#pending.set(id, {timeout, resolve, reject});
      try {
        this.send({id, method, params});
      } catch (error) {
        this.#pending.delete(id);
        clearTimeout(timeout);
        reject(error);
      }
    });
  }

  async initialize() {
    const response = await this.call('initialize', {clientInfo: {name: 'bgent', title: 'Bgent', version: '0.2.0'}});
    this.send({method: 'initialized'});
    return response;
  }

  async close() {
    this.#terminate('App Server disconnected.');
    this.#child.stdin.end();
    const timer = setTimeout(() => this.#child.kill(), 1500);
    try { await this.#stopped; }
    finally { clearTimeout(timer); }
  }
}

const empty = {total: 0, input: 0, cached: 0, output: 0, reasoning: 0};
const usageDelta = (newValue, base) => Object.fromEntries(Object.entries(newValue).map(([key, value]) => [
  key, value == null || base?.[key] == null || value < base[key] ? null : value - base[key],
]));
const approvalMethods = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']);
const inputText = (text) => [{type: 'text', text, text_elements: []}];

export class ManagedCodex {
  constructor(db, notify) {
    this.db = db;
    this.notify = notify;
    this.approvals = new Map();
  }
  rpc = null;
  connecting = false;
  windows = [];
  quotaAt = null;
  quotaError = '';
  models = [];
  selection = null;
  #questionDir = null;
  thread = null;
  turn = null;
  active = false;
  message = '';
  failure = '';
  usage = null;
  #turnStart = 0;
  #baseline = empty;
  #lastTotal = empty;
  #budgetSent = false;
  #warningSent = false;
  #steers = 0;
  #lastSteer = 0;
  #pendingOperation = false;

  state() {
    const {root, reserve} = readPolicy(this.db);
    const sessions = get(this.db, 'managed-threads', []).filter((session) => root && session.root === root)
      .map(({id, model, at}) => ({id, model, at}));
    const windows = this.windows.map(({trend, sample, ...window}) => ({...window, forecast: quotaForecast({...window, trend}, reserve)}));
    return {connected: Boolean(this.rpc && !this.connecting), connecting: this.connecting, active: this.active,
      windows, quotaAt: this.quotaAt, quotaError: this.quotaError, models: this.models, thread: this.thread,
      turn: this.turn, message: this.message, failure: this.failure, usage: this.usage, selection: this.selection,
      approvals: [...this.approvals.values()], sessions};
  }

  async connect(executable, cwd) {
    if (this.rpc || this.connecting) return;
    this.connecting = true;
    this.failure = '';
    try {
      if (!cwd) this.#questionDir = mkdtempSync(join(tmpdir(), 'bgent-question-'));
      const rpc = new AppServer(executable, {cwd: cwd || this.#questionDir});
      this.rpc = rpc;
      rpc.on('closed', (reason) => {
        if (this.rpc !== rpc) return;
        this.rpc = null;
        this.active = false;
        this.thread = null;
        this.turn = null;
        this.approvals.clear();
        this.windows = [];
        this.quotaAt = null;
        this.models = [];
        this.#clearQuestionDir();
        this.failure = reason;
      });
      rpc.on('notification', (message) => {
        try { this.#notification(message); } catch (error) { this.failure = error.message; }
      });
      rpc.on('request', (request) => {
        try { this.#request(request); } catch (error) { this.failure = error.message; }
      });
      await rpc.initialize();
      const options = new Map();
      let cursor;
      for (let page = 0; page < 10; page++) {
        const list = await rpc.call('model/list', {limit: 100, includeHidden: false, cursor}).catch(() => null);
        for (const item of list?.data ?? []) {
          if (!item.model || item.hidden || (item.inputModalities?.length && !item.inputModalities.includes('text'))) continue;
          options.set(item.model, {id: item.model, label: item.displayName || item.model});
        }
        if (!list?.nextCursor || list.nextCursor === cursor) break;
        cursor = list.nextCursor;
      }
      this.models = [...options.values()];
      await this.refreshQuota();
    } catch (error) {
      this.rpc?.close();
      if (!this.rpc) this.#clearQuestionDir();
      this.failure = error.message;
      throw error;
    } finally {
      this.connecting = false;
    }
  }

  async refreshQuota() {
    const rpc = this.rpc;
    if (!rpc) throw Error('Connect the local Codex App Server first.');
    try {
      const response = await rpc.call('account/rateLimits/read');
      if (this.rpc === rpc) this.#rateLimits(response, true);
    } catch (error) {
      this.quotaError = error.message;
    }
    return this.windows;
  }

  #rateLimits(response, full = false) {
    this.quotaAt = Date.now();
    this.windows = ingestQuota(this.windows, quotaWindows(response), this.quotaAt, full);
    this.quotaError = '';
  }

  #request({method, id, params}) {
    if (approvalMethods.has(method) && this.thread && params?.threadId === this.thread && this.approvals.size < 10) {
      const command = typeof params.command === 'string' ? params.command : '';
      const acceptable = method === 'item/commandExecution/requestApproval' && !!command && command.length <= 4000 &&
        typeof params.cwd === 'string' && params.cwd.length <= 1024 &&
        (!Array.isArray(params.availableDecisions) || params.availableDecisions.includes('accept'));
      this.approvals.set(JSON.stringify(id), {id, method, command: command.slice(0, 4000),
        cwd: params.cwd?.slice?.(0, 1024) ?? '', reason: params.reason?.slice?.(0, 500) ?? '', acceptable});
      this.notify?.('approval');
      return;
    }
    this.rpc?.send({id, error: {code: -32601, message: 'This request is unsupported by Bgent.'}});
    logEvent(this.db, {source: 'app-server', event: 'server-request', code: 'unsupported'});
  }

  approve(id, accept) {
    const key = JSON.stringify(id);
    const pending = this.approvals.get(key);
    if (!pending || (accept && !pending.acceptable) || !this.rpc) throw Error('This request cannot be approved.');
    const decision = accept ? 'accept' : 'decline';
    this.rpc.send({id, result: {decision}});
    this.approvals.delete(key);
    logEvent(this.db, {source: 'app-server', event: 'approval', code: decision});
  }

  #notification({method, params}) {
    if (method === 'account/rateLimits/updated') {
      this.#rateLimits(params);
      return;
    }
    if (method === 'serverRequest/resolved') {
      this.approvals.delete(JSON.stringify(params?.requestId));
      return;
    }
    if (!params || !this.thread || params.threadId !== this.thread) return;
    const session = digest(this.thread);
    if (method === 'turn/started') {
      if (!this.active) return;
      this.turn = params.turn.id;
      logEvent(this.db, {source: 'app-server', event: method, session, turn: digest(this.turn)});
    } else if (method === 'turn/completed') {
      if (params.turn.id !== this.turn && this.turn) return;
      this.turn = params.turn.id;
      this.active = false;
      this.approvals.clear();
      if (params.turn.status === 'failed') this.failure = 'Codex reported a failed turn.';
      logEvent(this.db, {source: 'app-server', event: method, session, turn: digest(this.turn),
        code: ['completed', 'failed', 'interrupted'].includes(params.turn.status) ? params.turn.status : ''});
    } else if (method === 'item/agentMessage/delta' && params.turnId === this.turn && typeof params.delta === 'string') {
      this.message = (this.message + params.delta).slice(-24_000);
    } else if (method === 'thread/tokenUsage/updated' && params.turnId === this.turn && params.tokenUsage?.total) {
      const total = tokenCounts(params.tokenUsage.total);
      this.#lastTotal = total;
      this.usage = usageDelta(total, this.#baseline);
      const known = get(this.db, 'managed-threads', []);
      put(this.db, 'managed-threads', known.map((item) => item.id === this.thread ? {...item, total} : item));
      if (this.usage.total != null) {
        this.db.prepare('INSERT INTO managed_usage(turn,at,tokens,details) VALUES(?,?,?,?) ' +
          'ON CONFLICT(turn) DO UPDATE SET tokens=excluded.tokens,details=excluded.details')
          .run(digest(this.turn), this.#turnStart, this.usage.total, JSON.stringify(this.usage));
        this.db.prepare('DELETE FROM managed_usage WHERE at < ?').run(Date.now() - 90 * 86400000);
      }
    }
  }

  #sum(since) {
    return this.db.prepare('SELECT COALESCE(SUM(tokens),0) AS tokens FROM managed_usage WHERE at>=?').get(since).tokens;
  }

  async run({text, model, resume, autoModel = false, question = false}) {
    if (!this.rpc || this.connecting || this.active || this.#pendingOperation) throw Error('Connect Codex and finish the active turn first.');
    if (typeof text !== 'string' || !text.trim() || text.length > 24_000) throw Error('Enter a task prompt of up to 24,000 characters.');
    const policy = readPolicy(this.db);
    const baseline = get(this.db, 'checkpoint');
    if (question === true) {
      if (resume || policy.root || baseline || !this.#questionDir) throw Error('Reconnect without a workspace for a read-only question.');
    } else if (question || !sameWorkspacePath(baseline?.root, policy.root)) {
      throw Error('Capture a checkpoint for the current workspace first.');
    }
    if (model && !this.models.some((option) => option.id === model)) throw Error('Choose an available model.');
    this.#pendingOperation = true;
    try {
      if (policy.reserve && !policy.paused && policy.mode === 'strict') {
        if (!this.quotaAt || Date.now() - this.quotaAt > 60_000) await this.refreshQuota();
        const freshness = (window) => Date.now() - window.observedAt <= 120_000 && (!window.reset || window.reset > Date.now() / 1000);
        const relevant = this.windows.filter(freshness);
        const usable = !this.quotaError && relevant.length > 0;
        if (!usable || reserveReached(relevant, policy.reserve)) {
          logEvent(this.db, {source: 'app-server', event: 'start-withheld', code: usable ? 'quota-reserve' : 'quota-unknown'});
          throw Error(usable ? 'Official quota reached the configured reserve.' : 'The configured reserve requires current official quota data.');
        }
      }
      const now = Date.now();
      if (!policy.paused && policy.mode === 'strict' &&
        ((policy.dailyTokens && this.#sum(now - 86400000) >= policy.dailyTokens) ||
        (policy.weeklyTokens && this.#sum(now - 7 * 86400000) >= policy.weeklyTokens))) {
        logEvent(this.db, {source: 'app-server', event: 'start-withheld', code: 'token-budget'});
        throw Error('The managed token budget has been reached.');
      }
      const known = get(this.db, 'managed-threads', []);
      const previous = resume ? known.find((item) => item.id === resume && sameWorkspacePath(item.root, policy.root)) : null;
      if (resume && !previous) throw Error('Only Bgent-managed sessions for this workspace can be resumed.');
      const plan = autoModel === true && !model ? planModel(text, this.models, previous?.model) : null;
      const selected = model || plan?.id;
      const params = {cwd: question ? this.#questionDir : policy.root, ...(selected ? {model: selected} : {})};
      if (question) Object.assign(params, {ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never'});
      const rpc = this.rpc;
      if (!rpc) throw Error('App Server disconnected.');
      let opened;
      if (previous) {
        const resumeParams = {...params, threadId: previous.id};
        try {
          opened = await rpc.call('thread/resume', {...resumeParams, excludeTurns: true}, 25_000);
        } catch (error) {
          // Older clients reject this option before resuming. Never retry a
          // timeout, a disconnected server or the model turn itself.
          if (rpc !== this.rpc || error.message !== 'thread/resume.excludeTurns requires experimentalApi capability') throw error;
          opened = await rpc.call('thread/resume', resumeParams, 25_000);
        }
      } else {
        opened = await rpc.call('thread/start', params, 25_000);
      }
      const currentRoot = readPolicy(this.db).root;
      if (!opened?.thread?.id || this.rpc !== rpc || (question ? !!currentRoot : !sameWorkspacePath(currentRoot, policy.root))) {
        throw Error('Session could not start for the selected workspace.');
      }
      if (question && (!opened.thread.ephemeral || opened.sandbox?.type !== 'readOnly' ||
          opened.approvalPolicy !== 'never' || !sameWorkspacePath(opened.cwd, this.#questionDir))) {
        throw Error('Codex could not confirm the temporary read-only session. No question was sent.');
      }
      if (selected && opened.model !== selected) {
        throw Error('Codex returned a different model. Choose an available model or Codex default.');
      }
      this.selection = {model: opened.model ?? selected ?? null, reason: plan?.reason ?? (model ? 'manual' : 'default'),
        tier: plan?.tier};
      this.thread = opened.thread.id;
      this.turn = null;
      this.#baseline = previous ? previous.total : empty;
      this.#lastTotal = this.#baseline;
      this.usage = null;
      this.message = '';
      this.failure = '';
      this.#turnStart = Date.now();
      this.#steers = 0;
      this.#lastSteer = 0;
      this.#budgetSent = false;
      this.#warningSent = false;
      const entry = {id: this.thread, root: policy.root, at: Date.now(), model: this.selection.model, total: this.#lastTotal};
      const threads = [entry, ...known.filter(item => item.id !== this.thread)];
      put(this.db, 'managed-threads', [...threads.filter(item => item.root).slice(0, 200),
        ...threads.filter(item => !item.root).slice(0, 12)]);
      this.active = true;
      const response = await rpc.call('turn/start', {threadId: this.thread, input: inputText(text.trim()),
        ...(selected ? {model: selected} : {})}, 25_000);
      this.turn ??= response.turn.id;
      return this.thread;
    } catch (error) {
      if (!this.turn) this.active = false;
      throw error;
    } finally {
      this.#pendingOperation = false;
    }
  }

  async steer(text) {
    const policy = readPolicy(this.db);
    if (!this.active || !this.turn || !this.rpc || typeof text !== 'string' || !text.trim() || text.length > 500) {
      throw Error('An active managed turn and feedback up to 500 characters are required.');
    }
    if (this.#steers >= policy.maxInterventions || Date.now() - this.#lastSteer < policy.cooldownSeconds * 1000) {
      throw Error('The configured feedback limit or cooldown is active.');
    }
    this.#steers++;
    this.#lastSteer = Date.now();
    await this.rpc.call('turn/steer', {threadId: this.thread, expectedTurnId: this.turn, input: inputText(text.trim())});
    logEvent(this.db, {source: 'app-server', event: 'turn/steer', code: 'user-requested'});
  }

  async interrupt(code = 'user-requested') {
    if (!this.active || !this.turn || !this.rpc) throw Error('There is no active managed turn.');
    const {thread, turn} = this;
    await this.rpc.call('turn/interrupt', {threadId: thread, turnId: turn});
    logEvent(this.db, {source: 'app-server', event: 'turn/interrupt', code, session: digest(thread), turn: digest(turn)});
  }

  async checkBudget() {
    const policy = readPolicy(this.db);
    if (!this.active || !this.thread || !this.turn || this.#budgetSent || policy.paused) return;
    const now = Date.now();
    const requests = this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE source='hook' AND event='PreModelRequest' AND session=? AND turn=?")
      .get(digest(this.thread), digest(this.turn)).n;
    const scopeDenials = this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE source='hook' AND code='blocked-scope' AND session=? AND turn=?")
      .get(digest(this.thread), digest(this.turn)).n;
    const reason = [
      [policy.maxTokens && this.usage?.total >= policy.maxTokens, 'task-token-budget'],
      [policy.maxRequests && requests >= policy.maxRequests, 'task-request-budget'],
      [policy.maxMinutes && now - this.#turnStart >= policy.maxMinutes * 60_000, 'task-time-budget'],
      [policy.dailyTokens && this.#sum(now - 86400000) >= policy.dailyTokens, 'daily-token-budget'],
      [policy.weeklyTokens && this.#sum(now - 7 * 86400000) >= policy.weeklyTokens, 'weekly-token-budget'],
      [scopeDenials >= policy.failures, 'repeated-scope-denials'],
    ].find(([reached]) => reached)?.[1];
    if (!reason) {
      const high = (policy.maxTokens && this.usage?.total >= policy.maxTokens * .8) ||
        (policy.maxRequests && requests >= policy.maxRequests * .8) ||
        (policy.maxMinutes && now - this.#turnStart >= policy.maxMinutes * 48_000);
      if (high && !this.#warningSent) {
        this.#warningSent = true;
        logEvent(this.db, {source: 'app-server', event: 'budget', code: 'budget-near-limit'});
        this.notify?.('budget-warning');
      }
      return;
    }
    this.#budgetSent = true;
    logEvent(this.db, {source: 'app-server', event: 'budget', code: reason});
    this.notify?.('budget');
    if (policy.mode === 'strict' && policy.authorizeInterrupt) {
      try { await this.interrupt(reason); } catch (error) { this.failure = error.message; }
    }
  }

  #clearQuestionDir() {
    if (!this.#questionDir) return;
    try { rmdirSync(this.#questionDir); } catch { /* Leave non-empty or busy directories intact. */ }
    this.#questionDir = null;
  }

  disconnect() {
    return this.rpc?.close();
  }
}

