import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, session, shell, Tray } from 'electron';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, realpathSync, readdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import { AppServer, ManagedCodex } from '../core/app-server.mjs';
import { clientPath, gravityModels, runClient } from '../core/client-question.mjs';
import { gitBinary, locate, runCheck, sameWorkspacePath } from '../core/git.mjs';
import { configureHooks, installationHealthy, makeHandler, supportedEvents } from '../core/hooks-config.mjs';
import { generateRules, renderRules } from '../core/rules.mjs';
import { get, logEvent, openStore, put, readPolicy, restoreFolder, savePolicy, snapshot, transaction, useTaskMonitor } from '../core/store.mjs';
import { LogReader } from '../core/log-reader.mjs';
import { codexResources } from '../core/resources.mjs';
import { buildCheckpointBrief, buildEfficiencyReport, codexUsage, pricingModel, taskEvidence } from '../core/report.mjs';
import { pricingModels, pricingSource } from '../core/pricing.mjs';
import { grantTestException } from '../core/patch-guard.mjs';
import { ANTIGRAVITY_EVENTS, CLAUDE_EVENTS, identityField, installationKey } from '../core/agents.mjs';

const folder = dirname(fileURLToPath(import.meta.url));
const entry = pathToFileURL(join(folder, '../dist/index.html')).href;
const icon = join(folder, '../assets/icon.png');
const codeHome = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
const logReader = new LogReader();
let database;
let db;
let managed;
let clientRequest;
let gravityCatalog = [];
let window;
let tray;
let quitting = false;
let scanBusy = false;
let scanError = '';
let selecting = false;
let verifyBusy = false;
let stopSeen = 0;
let alertSeen = 0;
let lastScan = 0;
let interval;
let resource = {pid: null, memory: null, at: null, error: ''};
let resourceBusy = false;
const cn = () => (db ? readPolicy(db).language : 'system') === 'zh' ||
  ((db ? readPolicy(db).language : 'system') === 'system' && /^zh(?:-|$)/i.test(app.getLocale()));
const t = (en, zh) => cn() ? zh : en;

function findCodex() {
  const explicit = db && get(db, 'codex-bin');
  if (explicit && existsSync(explicit)) return explicit;
  const found = locate('codex');
  if (found) return found;
  if (process.platform === 'darwin') {
    const candidates = ['/Applications/Codex.app/Contents/Resources/codex', join(homedir(), 'Applications/Codex.app/Contents/Resources/codex')];
    return candidates.find(existsSync) ?? null;
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const base = join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    try {
      return readdirSync(base, {withFileTypes: true}).filter((entry) => entry.isDirectory())
        .map((entry) => join(base, entry.name, 'codex.exe'))
        .filter(existsSync).sort((a,b) => lstatSync(b).mtimeMs - lstatSync(a).mtimeMs)[0] ?? null;
    } catch {}
  }
  return null;
}

let cliCache = {path: null, version: '', at: 0};
function codexInfo() {
  const path = findCodex();
  if (path === cliCache.path && Date.now() - cliCache.at < 30_000) return cliCache;
  let version = '';
  if (path) {
    try { version = execFileSync(path, ['--version'], {encoding: 'utf8', timeout: 2400, maxBuffer: 8192, windowsHide: true}).trim(); } catch {}
  }
  cliCache = {path, version, at: Date.now()};
  return cliCache;
}

function nativeAlert(kind) {
  if (!Notification.isSupported() || readPolicy(db).paused) return;
  const bodies = {
    approval: t('A managed Codex turn is waiting for your decision.', '受管理的 Codex 任务正在等待人工审批。'),
    budget: t('A managed turn reached a configured budget.', '受管理的任务已达到设置的预算。'),
    'budget-warning': t('A managed turn is approaching a configured budget.', '受管理的任务接近设置的预算。'),
    guard: t('Review the new supervision evidence in Activity.', '请在活动页查看新的监督证据。'),
  };
  new Notification({title: 'Bgent', body: bodies[kind], icon}).show();
}

async function chooser(title, properties, filters) {
  const result = await dialog.showOpenDialog(window, {title, properties, filters});
  return result.canceled ? null : realpathSync(result.filePaths[0]);
}

function worker(operation, data) {
  return new Promise((done, fail) => {
    const task = new Worker(new URL('./scan-worker.mjs', import.meta.url), {workerData: {database, operation, data, gitBinary}});
    const timeout = setTimeout(() => {
      task.terminate();
      fail(Error('Workspace analysis timed out.'));
    }, 90_000);
    task.once('message', (message) => {
      clearTimeout(timeout);
      if (message.error) fail(Error(message.error));
      else done(message.value);
    });
    task.once('error', (error) => { clearTimeout(timeout); fail(error); });
    task.once('exit', (code) => {
      clearTimeout(timeout);
      fail(Error('Workspace analyzer exited (' + code + ').'));
    });
  });
}

async function scan(operation, data) {
  if (scanBusy || verifyBusy) throw Error('A workspace operation is already running.');
  scanBusy = true;
  try {
    const result = await worker(operation, data);
    if (operation !== 'recovery') scanError = '';
    return result;
  } catch (error) {
    let message = error.message;
    if (message.startsWith('Folder too large')) message = t(message, '文件太多，请选择更小的项目文件夹。');
    else if (message.startsWith('Folder tracking changed')) message = t(message, '文件跟踪方式已变化，请在工作区重新建立检查点。');
    else if (/EACCES|EPERM|ENOENT/.test(message)) message = t('Cannot read this folder. Check its location and permissions.', '无法读取文件夹，请检查位置和访问权限。');
    if (operation === 'scan') scanError = message;
    throw Error(message);
  } finally {
    scanBusy = false;
    lastScan = Date.now();
  }
}

function configPath(scope, agent) {
  if (agent === 'claude-code' && scope === 'tasks') return resolve(process.env.CLAUDE_CONFIG_DIR || join(app.getPath('home'), '.claude'), 'settings.json');
  if (agent === 'antigravity' && scope === 'tasks') return join(app.getPath('home'), '.gemini', 'config', 'hooks.json');
  if (agent === 'codex' && (scope === 'tasks' || scope === 'user')) return join(codeHome, 'hooks.json');
  if (scope !== 'project' || !readPolicy(db).root) throw Error('Choose a project folder first.');
  const root = readPolicy(db).root;
  const config = join(root, agent === 'claude-code' ? '.claude' : '.codex');
  if (existsSync(config) && (lstatSync(config).isSymbolicLink() || realpathSync(config) !== config)) {
    throw Error('The project hooks directory redirects outside its expected path.');
  }
  return join(config, agent === 'claude-code' ? 'settings.local.json' : 'hooks.json');
}

async function permission(message, detail, confirmLabel) {
  const result = await dialog.showMessageBox(window, {
    type: 'question', message, detail, buttons: [t('Cancel', '取消'), confirmLabel], defaultId: 0, cancelId: 0,
  });
  return result.response === 1;
}

let usageCache;
function dashboardUsage(tasks) {
  const now = new Date();
  // Tool events do not change token totals. Rebuild after relevant receipts,
  // retention trimming, a change in the visible turns or local midnight.
  const {oldest, latest} = db.prepare("SELECT (SELECT MIN(id) FROM events) oldest, " +
    "(SELECT MAX(id) FROM events WHERE source='hook' AND event IN ('PostModelRequest','Stop','Interrupt')) latest").get();
  const key = JSON.stringify([now.toDateString(), now.getTimezoneOffset(), oldest, latest, pricingModel(db), tasks.map(task => task.id).sort()]);
  if (usageCache?.key !== key) usageCache = {key, data: codexUsage(db, tasks, now.getTime())};
  return usageCache.data;
}

function currentState() {
  const state = snapshot(db);
  const installed = get(db, 'installation');
  const otherProject = !!installed && installed.path !== join(codeHome, 'hooks.json') &&
    !sameWorkspacePath(dirname(dirname(installed.path)), state.policy.root);
  const healthy = !otherProject && installationHealthy(installed);
  const claudeHealthy = installationHealthy(get(db, 'claude-installation'));
  const gravityHealthy = installationHealthy(get(db, 'antigravity-installation'));
  const userHooks = installed?.path === join(codeHome, 'hooks.json');
  if (!installed?.tasks) usageCache = undefined;
  return {...state, codexUsage: installed?.tasks ? dashboardUsage(state.tasks) : undefined,
    scanError, otherProject, userHooks, version: app.getVersion(), platform: process.platform, locale: app.getLocale(), cli: codexInfo(), healthy,
    listener: healthy ? state.listener : null, managed: managed.state(),
    claudeHealthy, claudeListener: claudeHealthy ? state.claudeListener : null,
    gravityHealthy, gravityListener: gravityHealthy ? state.gravityListener : null,
    evidence: taskEvidence(db), log: {path: logReader.path, counts: logReader.counts, error: logReader.error}, resource, busy: scanBusy || verifyBusy,
  };
}

let configBusy = false;
async function updateHooks(operation, scope, agent = 'codex') {
  if (configBusy || selecting) throw Error('Finish the current setup first.');
  configBusy = true;
  try {
    const installKey = installationKey(agent);
    const field = identityField(agent);
    const installed = get(db, installKey);
    const previousId = readPolicy(db)[field];
    const path = operation === 'remove' ? installed?.path : configPath(scope, agent);
    const tasks = scope === 'tasks' && operation === 'install';
    const codexTasks = agent === 'codex' && tasks;
    const name = agent === 'antigravity' ? 'Antigravity' : 'Claude Code';
    if (codexTasks && (scanBusy || verifyBusy || managed.active || managed.connecting)) {
      throw Error(t('Finish the active operation first.', '请等待当前操作完成。'));
    }
    if (codexTasks && installed?.path === path && installationHealthy(installed)) {
      const switchMode = await permission(t('Monitor all local Codex tasks?', '切换为监测所有本地 Codex 任务？'),
        t('Keep your existing user hooks. Bgent will record task events locally across projects, stop folder checks and save the current checkpoint. Folder protections will be off.',
          '沿用现有用户级连接，跨项目在本机记录任务事件。停止文件夹检查，保留检查点，并关闭文件夹相关拦截。'),
        t('Switch to tasks', '切换到任务监测'));
      if (!switchMode) return false;
      transaction(db, () => useTaskMonitor(db));
      managed.disconnect();
      scanError = '';
      return true;
    }
    if (!path || (operation === 'install' && !tasks && !readPolicy(db).root)) throw Error('Choose a project folder first.');
    if (operation === 'install' && installed && installed.path !== path) throw Error('Remove the previous Bgent hooks before changing installation scope.');
    const version = agent === 'codex' ? codexInfo().version : name;
    const profile = agent === 'antigravity' ? ANTIGRAVITY_EVENTS : agent === 'claude-code' ? CLAUDE_EVENTS : supportedEvents(version);
    const events = operation === 'install' ? profile : installed.events;
    if (!events.length) throw Error(t('Install or update Codex, then try again.', '请安装或更新 Codex 后重试。'));
    const identity = operation === 'install' ? randomUUID() : previousId;
    const script = app.isPackaged ? join(process.resourcesPath, 'core', 'hook.mjs') : join(folder, '../core/hook.mjs');
    const handler = operation === 'install'
      ? makeHandler(process.execPath, script, database, identity, gitBinary, true, process.platform, agent) : installed.handler;
    const confirmed = await permission(
      codexTasks ? t('Monitor local Codex tasks?', '开始监测本机 Codex 任务？') :
        tasks ? t('Monitor all local ' + name + ' tasks?', '监测本机所有 ' + name + ' 任务？') :
        operation === 'install' ? t('Install Bgent hooks?', '安装 Bgent Hooks？') : t('Remove Bgent hooks?', '移除 Bgent Hooks？'),
      (codexTasks ? t('Record local Codex task events across projects, even when the window is closed. Folder checks and blocking will stop. The current checkpoint is saved.\n\n',
        '跨项目在本机记录 Codex 任务事件，关闭窗口后仍生效。停止文件夹检查和拦截，保留原检查点。\n\n') :
        tasks ? t('Record task metadata across projects, even when Bgent is closed. Prompts are classified locally and discarded. These hooks only observe.\n\n',
          '跨项目记录任务元数据，关闭窗口后仍生效。提示词仅用于本地分类，不保存原文。此连接仅观察。\n\n') : '') +
      path + '\n\n' + t('Bgent backs up the existing file before merging changes.', '修改前会备份已有文件。'),
      codexTasks ? t('Connect Codex', '连接 Codex') : operation === 'install' ? t('Install hooks', '安装 Hooks') : t('Remove hooks', '移除 Hooks'));
    if (!confirmed) return false;
    // Preserve unsupported events and other hook handlers when changing the installed event profile.
    const oldEvents = installed?.events ?? [];
    const previous = installed?.handler;
    const removedEvents = operation === 'install' ? oldEvents.filter((event) => !events.includes(event)) : [];
    const result = configureHooks(path, [handler], events, operation, previous, removedEvents, agent);
    transaction(db, () => {
      savePolicy(db, {[field]: operation === 'install' ? identity : ''});
      if (previousId) db.prepare('DELETE FROM kv WHERE key=?').run('hook-seen-' + previousId);
      put(db, installKey, operation === 'install' ? {agent, path, handler, events, version, tasks, backup: result.backup} : null);
      if (codexTasks) useTaskMonitor(db);
      put(db, agent + '-tasks', []);
      if (agent === 'codex') {
        put(db, 'hook-usage', null);
      }
      logEvent(db, {event: 'hooks', code: operation === 'install' ? 'installed' : 'removed', details: {agent, events: events.length}});
    });
    if (codexTasks) { managed.disconnect(); scanError = ''; }
    return true;
  } finally {
    configBusy = false;
  }
}

const preferenceKeys = new Set(['mode', 'paused', 'authorizeRepeat', 'authorizeRetryGuard', 'authorizeScope', 'authorizeInterrupt', 'authorizeTestIntegrity',
  'repeat', 'failures', 'maxInterventions', 'cooldownSeconds', 'allowed', 'forbidden', 'maxFiles',
  'maxDeps', 'reserve', 'maxTokens', 'maxRequests', 'maxMinutes', 'dailyTokens', 'weeklyTokens', 'language']);

const commands = {
  status: currentState,
  clientInfo: async agent => {
    const path = clientPath(agent);
    if (!path) return {found: false, models: []};
    if (agent === 'claude-code') return {found: true, models: ['haiku', 'sonnet', 'opus']};
    try { gravityCatalog = await gravityModels(path); }
    catch (error) {
      gravityCatalog = [];
      if (/please sign in|authentication required/i.test(error.stderr)) return {found: true, signIn: true, models: []};
    }
    return {found: true, models: gravityCatalog};
  },
  askClient: async ({agent, model, text}) => {
    const path = clientPath(agent);
    if (!path) throw Error(t('CLI unavailable. Install it and sign in first.', '未检测到命令行客户端，请先安装并登录。'));
    if (clientRequest) throw Error(t('Finish the current question first.', '请先等待当前提问结束。'));
    const options = agent === 'claude-code' ? ['haiku','sonnet','opus'] : gravityCatalog;
    if (model !== '' && !options.includes(model)) throw Error(t('Refresh the model list.', '请刷新模型列表。'));
    clientRequest = new AbortController();
    try {
      const result = await runClient(path, agent, model, text, clientRequest.signal);
      if (!readPolicy(db).paused) {
        const {total, cached, output, usd} = result;
        logEvent(db, {source: 'client', event: 'question', details: {agent, total, cached, output, usd}});
      }
      return result;
    } catch (error) {
      if (error.message === 'cancelled') throw Error(t('Question cancelled.', '已取消提问。'));
      if (error.message === 'timeout') throw Error(t('The client timed out.', '命令行客户端响应超时。'));
      throw Error(t('No successful response. Check CLI sign-in, model access and CLI version.',
        '未收到成功回执，请检查命令行客户端登录状态、模型权限及版本。'));
    } finally { clientRequest = undefined; }
  },
  cancelClient: () => clientRequest?.abort(),
  pricingModel: model => {
    if (model !== '' && !pricingModels.includes(model)) throw Error(t('Unsupported pricing model.', '暂不支持该模型的换算。'));
    put(db, 'pricing-model', model);
    return true;
  },
  openPricing: () => shell.openExternal(pricingSource),
  policy: (patch) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('Invalid settings.');
    const clean = {};
    for (const [key, value] of Object.entries(patch)) {
      if (!preferenceKeys.has(key)) throw Error('Unknown setting.');
      clean[key] = value;
    }
    const before = readPolicy(db);
    const after = savePolicy(db, clean);
    if (Object.keys(clean).some((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))) {
      logEvent(db, {event: 'policy', code: after.mode, details: {paused: after.paused,
        authorizeRepeat: after.authorizeRepeat, authorizeScope: after.authorizeScope, authorizeInterrupt: after.authorizeInterrupt,
        authorizeTestIntegrity: after.authorizeTestIntegrity, authorizeRetryGuard: after.authorizeRetryGuard}});
    }
    return true;
  },
  workspace: async (action) => {
    if (selecting || scanBusy || verifyBusy || managed.active || managed.connecting || configBusy) throw Error(t('Finish the active operation first.', '请等待当前操作完成。'));
    selecting = true;
    try {
      const previous = readPolicy(db).root;
      const saved = get(db, 'saved-folder');
      if (action === 'resume' && saved && !previous) {
        if (!existsSync(saved.root) || realpathSync.native(saved.root) !== saved.root) throw Error(t('Folder unavailable.', '原文件夹已移动或不可用。'));
        const restored = restoreFolder(db);
        managed.disconnect();
        scanError = '';
        return restored;
      }
      let root;
      if (action === 'new' && !previous && !saved) {
        root = mkdtempSync(join(app.getPath('documents'), 'Bgent-'));
      } else if (action === 'start' && previous) {
        root = previous;
      } else {
        root = await chooser(t('Choose project folder', '选择项目文件夹'), ['openDirectory']);
      }
      if (!root) return false;
      const changed = !sameWorkspacePath(previous, root);
      if (!changed && get(db, 'checkpoint')) return false;
      if (changed && (saved || get(db, 'checkpoint')) && !await permission(t('Switch folders?', '切换文件夹？'),
        t('This replaces the current checkpoint and recovery copy. Your project files stay in place.',
          '切换会替换当前检查点和恢复副本，原项目文件保持不变。'), t('Switch', '切换'))) return false;
      const started = await scan('select', {root, goal: t('Track file changes', '跟踪文件变化'),
        criteria: t('Review the changed files and any new findings.', '检查变更文件和新增问题。')});
      if (started && changed) managed.disconnect();
      return Boolean(started);
    } finally { selecting = false; }
  },
  openFolder: async () => {
    const root = readPolicy(db).root;
    if (!root || !lstatSync(root).isDirectory()) throw Error(t('Folder unavailable.', '文件夹不可用。'));
    const error = await shell.openPath(root);
    if (error) throw Error(error);
    return true;
  },
  checkpoint: (data) => scan('checkpoint', {...data, root: readPolicy(db).root}),
  scan: () => scan('scan'),
  recovery: async () => {
    if (!get(db, 'recovery-summary')?.files) throw Error('Create a checkpoint with recovery enabled first.');
    const parent = await chooser(t('Choose a parent folder for the recovery copy', '选择恢复副本的父文件夹'), ['openDirectory']);
    return parent ? scan('recovery', parent) : false;
  },
  report: async () => {
    const result = await dialog.showSaveDialog(window, {
      title: t('Export efficiency report', '导出效率报告'), defaultPath: 'bgent-efficiency.json',
      filters: [{name: 'JSON', extensions: ['json']}],
    });
    if (!result.filePath || result.canceled) return false;
    const report = buildEfficiencyReport(db, managed.windows);
    writeFileSync(result.filePath, JSON.stringify(report, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    return true;
  },
  brief: (prompt) => buildCheckpointBrief(db, prompt),
  testException: async (id) => {
    if (!Number.isSafeInteger(id)) throw Error('Invalid denial reference.');
    const event = db.prepare("SELECT details FROM events WHERE id=? AND code='blocked-test-integrity'").get(id);
    if (!event) throw Error('The denial is no longer available.');
    const evidence = JSON.parse(event.details);
    const confirmed = await permission(t('Approve one exact test patch retry?', '批准这一次测试补丁重试？'),
      evidence.path + '\n' + t('Matches this turn and file state. Expires after five minutes.', '仅匹配当前轮次和文件状态。五分钟后失效。'),
      t('Approve one retry', '批准一次重试'));
    return confirmed ? grantTestException(db, id) : false;
  },
  accept: async () => {
    if (managed.active) throw Error('Finish the active managed turn before accepting its result.');
    const baseline = get(db, 'checkpoint');
    const report = await scan('scan');
    if (!(await permission(t('Record acceptance for this task?', '记录此任务的验收？'),
      baseline.criteria + '\n\n' + t('Open findings', '待复查发现') + ' · ' + report.count,
      t('Record acceptance', '记录验收')))) return false;
    const current = await worker('revision', baseline.root);
    if (get(db, 'checkpoint')?.at !== baseline.at || current.key !== report.revision) {
      throw Error('Workspace changed during acceptance. Scan and review the latest evidence.');
    }
    const verification = get(db, 'verification');
    put(db, 'acceptance', {at: Date.now(), revision: report.revision, findings: report.count,
      verified: !!verification?.stable && verification.revision === report.revision && verification.code === 0 && !verification.timedOut});
    logEvent(db, {event: 'acceptance', code: 'accepted', details: {findings: report.count, partial: report.partial}});
    return true;
  },
  reopen: () => {
    put(db, 'acceptance', null);
    logEvent(db, {event: 'acceptance', code: 'reopened'});
    return true;
  },
  watch: (enabled) => { if (typeof enabled !== 'boolean') throw Error('Invalid watch setting.'); put(db, 'watch', enabled); return true; },
  rulesPreview: renderRules,
  rulesWrite: (data) => {
    if (!readPolicy(db).root) throw Error('Choose a workspace first.');
    return generateRules(readPolicy(db).root, data);
  },
  verify: async ({executable, args}) => {
    const policy = readPolicy(db);
    if (!policy.root || !get(db, 'checkpoint')) throw Error('Capture a checkpoint first.');
    if (verifyBusy || scanBusy || managed.active) throw Error('Finish the active operation before running a check.');
    if (typeof executable !== 'string' || !isAbsolute(executable) || !Array.isArray(args) ||
      args.length > 80 || args.some((arg) => typeof arg !== 'string' || arg.length > 8192 || arg.includes('\0'))) {
      throw Error('Use an absolute executable path and a JSON array of arguments.');
    }
    verifyBusy = true;
    try {
      if (!(await permission(t('Run this workspace command?', '运行此工作区命令？'),
        executable + '\n' + JSON.stringify(args).slice(0, 500) + '\n' + policy.root, t('Run check', '运行检查')))) return false;
      const before = await worker('revision', policy.root);
      const result = await runCheck(policy.root, executable, args);
      const after = await worker('revision', policy.root);
      put(db, 'verification', {...result, revision: after.key, stable: before.key === after.key && !before.partial && !after.partial});
      logEvent(db, {event: 'verification', code: result.timedOut ? 'timed-out' : result.code === 0 ? 'passed' : 'failed', details: {exit: result.code, elapsed: result.elapsed}});
      return true;
    } finally { verifyBusy = false; }
  },
  cliChoose: async () => {
    if (managed.rpc || managed.connecting) throw Error('Disconnect App Server before changing executable.');
    const path = await chooser(t('Choose the Codex executable', '选择 Codex 可执行文件'), ['openFile']);
    if (!path) return false;
    if (!lstatSync(path).isFile() || (process.platform === 'win32' && !path.toLowerCase().endsWith('.exe'))) {
      throw Error('Choose a regular Codex executable (.exe on Windows).');
    }
    const confirmed = await permission(t('Use this Codex executable?', '使用此 Codex 可执行文件？'), path, t('Use executable', '使用该文件'));
    if (!confirmed) return false;
    put(db, 'codex-bin', path);
    cliCache.at = 0;
    return true;
  },
  hookInstall: (scope) => updateHooks('install', scope),
  hookRemove: () => updateHooks('remove'),
  claudeInstall: () => updateHooks('install', 'project', 'claude-code'),
  claudeMonitor: () => updateHooks('install', 'tasks', 'claude-code'),
  gravityMonitor: () => updateHooks('install', 'tasks', 'antigravity'),
  gravityRemove: () => updateHooks('remove', 'tasks', 'antigravity'),
  claudeRemove: () => updateHooks('remove', 'project', 'claude-code'),
  hookProbe: async () => {
    const info = codexInfo();
    const installation = get(db, 'installation');
    const root = installation?.tasks ? homedir() : readPolicy(db).root;
    if (!info.version || !root || !installation) throw Error('Install hooks for the current workspace first.');
    const rpc = new AppServer(info.path, {cwd: root});
    try {
      await rpc.initialize();
      const result = await rpc.call('hooks/list', {cwds: [root]});
      const hookId = readPolicy(db).hookId;
      const hooks = (result?.data ?? []).flatMap((item) => item.hooks ?? []);
      return {found: !!hookId && hooks.some((item) => JSON.stringify(item).includes(hookId))};
    } finally { await rpc.close(); }
  },
  logChoose: async () => {
    const path = await chooser(t('Choose a local Codex JSONL log', '选择本地 Codex JSONL 日志'), ['openFile'], [{name: 'JSON Lines', extensions: ['jsonl']}]);
    if (!path) return false;
    if (!path.toLowerCase().endsWith('.jsonl') || !lstatSync(path).isFile()) throw Error('Choose a regular JSONL file.');
    logReader.select(path);
    logReader.read(db);
    return true;
  },
  logStop: () => { logReader.select(''); return true; },
  resourceStart: async (pid) => {
    resource = {...await codexResources(pid), error: ''};
    return true;
  },
  resourceStop: () => { resource = {pid: null, memory: null, at: null, error: ''}; return true; },
  connect: async () => {
    if (selecting || configBusy) throw Error('Finish the current setup first.');
    const {path, version} = codexInfo();
    if (!path || !version) throw Error('No Codex CLI executable was detected.');
    await managed.connect(path, readPolicy(db).root || undefined);
    return true;
  },
  disconnect: () => { if (managed.active) throw Error('Interrupt the current turn before disconnecting.'); managed.disconnect(); return true; },
  quota: () => managed.refreshQuota(),
  run: (input) => {
    if (selecting || configBusy) throw Error('Finish the current setup first.');
    return managed.run(input);
  },
  steer: (data) => managed.steer(data),
  interrupt: () => managed.interrupt(),
  approve: ({id, accept}) => {
    if (typeof accept !== 'boolean') throw Error('Invalid approval decision.');
    return managed.approve(id, accept);
  },
};

function openWindow() {
  if (window && !window.isDestroyed()) { window.show(); window.focus(); return; }
  window = new BrowserWindow({title: 'Bgent', width: 1260, height: 850, minWidth: 760, minHeight: 590, icon,
    autoHideMenuBar: true, backgroundColor: '#f5f4ee', webPreferences: {
      preload: join(folder, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true,
      spellcheck: false, devTools: !app.isPackaged,
    }});
  window.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  window.webContents.on('will-navigate', (event, url) => { if (url !== entry) event.preventDefault(); });
  window.on('close', (event) => {
    if (!quitting && tray) { event.preventDefault(); window.hide(); }
  });
  window.on('closed', () => { window = null; });
  void window.loadURL(entry);
}

function start() {
  app.setAppUserModelId('org.bgent.desktop');
  Menu.setApplicationMenu(null);
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const allowed = details.url.startsWith('file:') || details.url.startsWith('data:');
    callback({cancel: !allowed});
  });
  database = join(app.getPath('userData'), 'guard.sqlite3');
  db = openStore(database);
  managed = new ManagedCodex(db, nativeAlert);
  logReader.select('');
  alertSeen = db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM events').get().id;
  stopSeen = alertSeen;
  ipcMain.handle('bgent:command', async (event, name, payload) => {
    if (event.sender !== window?.webContents || event.senderFrame?.url !== entry || !Object.hasOwn(commands, name)) {
      throw Error('Invalid desktop request.');
    }
    try { return {ok: true, result: (await commands[name](payload)) ?? null}; }
    catch (error) { return {ok: false, error: String(error.message ?? error).slice(0, 900)}; }
  });
  try {
    tray = new Tray(nativeImage.createFromPath(icon).resize({width: 20, height: 20}));
    tray.setToolTip('Bgent');
    tray.setContextMenu(Menu.buildFromTemplate([
      {label: t('Open Bgent', '打开 Bgent'), click: openWindow},
      {label: t('Quit Bgent', '退出 Bgent'), click: () => app.quit()},
    ]));
    tray.on('click', openWindow);
  } catch {}
  interval = setInterval(() => {
    try {
      const policy = readPolicy(db);
      void managed.checkBudget().catch(() => {});
      if (policy.paused) return;
      logReader.read(db);
      if (!resourceBusy && resource.pid && Date.now() - resource.at > 15_000) {
        const pid = resource.pid;
        resourceBusy = true;
        void codexResources(pid).then((result) => {
          if (resource.pid === pid) resource = {...result, error: ''};
        }).catch(() => {
          if (resource.pid === pid) resource = {pid: null, memory: null, at: Date.now(), error: t('Codex process is no longer available.', 'Codex 进程已不可用。')};
        }).finally(() => { resourceBusy = false; });
      }
      const alert = db.prepare("SELECT MAX(id) AS id FROM events WHERE source='hook' AND code IN ('repeat-error','blocked-scope','blocked-repeat','blocked-test-retry','blocked-test-integrity')").get().id;
      if (alert > alertSeen) {
        alertSeen = alert;
        if (policy.mode !== 'observe') nativeAlert('guard');
      }
      if (!policy.root || configBusy || selecting || scanBusy || verifyBusy || Date.now() - lastScan <= 20_000) return;
      const stop = db.prepare("SELECT MAX(id) AS id FROM events WHERE source='hook' AND event='Stop' AND json_extract(details,'$.passive') IS NULL").get().id;
      if ((get(db, 'watch') || stop > stopSeen) && get(db, 'task-progress')) {
        stopSeen = stop ?? stopSeen;
        void scan('scan', {background: lastScan > 0}).catch(() => logEvent(db, {event: 'workspace-scan', code: 'scan-error'}));
      }
    } catch {}
  }, 3000);
  openWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (db) openWindow(); });
  app.on('activate', () => { if (db) openWindow(); });
  app.on('window-all-closed', () => { if (!tray) app.quit(); });
  app.on('before-quit', () => {
    clientRequest?.abort();
    quitting = true;
    clearInterval(interval);
    void managed?.disconnect();
  });
  void app.whenReady().then(start).catch((error) => {
    console.error('Bgent startup failed:', error.message);
    dialog.showErrorBox('Bgent', String(error.message).slice(0, 800));
    app.exit(1);
  });
}

