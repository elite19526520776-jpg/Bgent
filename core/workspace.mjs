import { existsSync, lstatSync, mkdirSync, mkdtempSync, opendirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import posix from 'node:path/posix';
import { absoluteFile, git, gitBinary, physicalPath, repoRoot } from './git.mjs';
import { analyzeFile, isTest, supported } from './quality.mjs';
import { comparePaths } from './tool-evidence.mjs';
import { clearSavedFolder, digest, get, logEvent, mergedPolicy, put, readPolicy, savePolicy, transaction } from './store.mjs';
import { countReviewFindings } from './report.mjs';

const maxFile = 512 * 1024;
const maxTotal = 64 * 1024 * 1024;
const limit = 3000;
const recoveryCap = 8 * 1024 * 1024;
const omitRecovery = /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|ed25519))$|\.(?:pem|key|p12|pfx)$/i;
const sortUnique = (values) => [...new Set(values)].sort();
const qualityCache = new Map();

export function dependencies(path, text) {
  if (/(?:^|\/)package\.json$/.test(path)) {
    const data = JSON.parse(text);
    return Object.keys({...data.dependencies, ...data.devDependencies, ...data.optionalDependencies, ...data.peerDependencies});
  }
  if (/(?:^|\/)Cargo\.toml$/.test(path)) {
    const sections = text.split(/^\s*\[/m);
    return sections.filter((section) => /^[\w.-]*dependencies\]/.test(section))
      .flatMap((section) => [...section.matchAll(/^\s*([\w-]+)\s*=/gm)].map((line) => line[1]));
  }
  if (/(?:^|\/)requirements[\w.-]*\.txt$/.test(path)) {
    return text.split(/\r?\n/).flatMap((line) => /^\s*([A-Za-z0-9][\w.-]*)/.exec(line)?.slice(1) ?? []);
  }
  if (/(?:^|\/)pyproject\.toml$/.test(path)) {
    const project = text.split(/^\[/m).find((section) => /^project\]/.test(section)) ?? '';
    const list = /^dependencies\s*=\s*\[([\s\S]*?)^\]/m.exec(project)?.[1] ??
      /^dependencies\s*=\s*\[([^\r\n]*)\]/m.exec(project)?.[1] ?? '';
    const poetry = text.split(/^\[/m).find((section) => /^tool\.poetry\.dependencies\]/.test(section)) ?? '';
    return [...list.matchAll(/["']([A-Za-z0-9][\w.-]*)/g), ...poetry.matchAll(/^([\w.-]+)\s*=/gm)].map((match) => match[1]);
  }
  return [];
}

const excludedDirs = /^(?:node_modules|vendor|dist|build|target|out|coverage|__pycache__|venv)$/i;

function folderFiles(root) {
  const list = [];
  const pending = [''];
  let entries = 0;
  while (pending.length) {
    const relative = pending.pop();
    const directory = join(root, relative || '.');
    if (physicalPath(directory) !== directory) throw Error('Folder changed during scan. Try again.');
    const handle = opendirSync(directory);
    try {
      let entry;
      while ((entry = handle.readSync())) {
        if (++entries > 20000) throw Error('Folder too large. Choose a smaller project folder.');
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const path = relative ? relative + '/' + entry.name : entry.name;
        if (entry.isDirectory()) {
          if (!excludedDirs.test(entry.name)) pending.push(path);
        } else if (entry.isFile() && !omitRecovery.test(path)) {
          if (list.length === limit) throw Error('Folder too large. Choose a smaller project folder.');
          list.push(path);
        }
      }
    } finally { handle.closeSync(); }
  }
  return {list: list.sort(), dirty: [], head: null, kind: 'folder'};
}

function workspaceFiles(root) {
  if (!gitBinary || !existsSync(join(root, '.git'))) return folderFiles(root);
  if (repoRoot(root) !== root) throw Error('Choose the project root folder.');
  const list = sortUnique(git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean));
  const dirty = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).split('\0').filter(Boolean)
    .flatMap((entry, index, rows) => {
      if (index > 0 && /^[RC]/.test(rows[index - 1])) return [];
      return entry.length >= 4 && entry[2] === ' ' ? [entry.slice(3)] : [];
    });
  const head = (() => { try { return git(root, ['rev-parse', 'HEAD']).trim(); } catch { return null; } })();
  return {list, dirty, head, kind: 'git'};
}

function capture(root, includeRecovery = false) {
  const {list, dirty, head, kind} = workspaceFiles(root);
  const files = Object.create(null);
  const formatting = Object.create(null);
  const sources = new Map();
  const recovery = includeRecovery ? {files: [], omitted: 0} : null;
  let recoveryRemaining = recoveryCap;
  let partial = list.length > limit;
  let remaining = maxTotal;
  for (const path of list.slice(0, limit)) {
    const file = absoluteFile(root, root, path);
    if (!file) { partial = true; if (recovery) recovery.omitted++; continue; }
    try {
      const info = lstatSync(file.target);
      if (info.isSymbolicLink()) {
        files[path] = 'link:' + digest(readlinkSync(file.target));
        if (recovery) recovery.omitted++;
      } else if (info.isFile() && info.size <= maxFile && info.size <= remaining) {
        const data = readFileSync(file.target);
        const hash = digest(data);
        files[path] = hash;
        remaining -= data.length;
        if (supported(path) || /(?:package\.json|Cargo\.toml|pyproject\.toml|requirements[\w.-]*\.txt)$/.test(path)) {
          sources.set(path, data);
        }
        if (supported(path)) formatting[path] = digest(data.toString('utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join('\n'));
        if (recovery) {
          if (data.length <= recoveryRemaining && !omitRecovery.test(path) && validRecoveryPath(path)) {
            recovery.files.push({path, hash, bytes: data.toString('base64')});
            recoveryRemaining -= data.length;
          } else recovery.omitted++;
        }
      } else {
        partial = true;
        if (recovery) recovery.omitted++;
        files[path] = 'metadata:' + info.size + ':' + info.mtimeMs + ':' + info.ctimeMs;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') { partial = true; if (recovery) recovery.omitted++; }
    }
  }
  if (recovery && list.length > limit) recovery.omitted += list.length - limit;
  return {files, sources, dirty: sortUnique(dirty), head, kind, partial, formatting, recovery};
}

function candidateImports(path, spec, paths) {
  const base = posix.dirname(path);
  const candidates = [];
  if (spec.startsWith('crate::')) {
    const index = path.indexOf('src/');
    if (index < 0) return null;
    const prefix = path.slice(0, index + 4) + spec.slice(7).replaceAll('::', '/');
    candidates.push(prefix + '.rs', prefix + '/mod.rs');
  } else if (path.endsWith('.py')) {
    const leading = /^\.+/.exec(spec)?.[0].length ?? 0;
    const prefix = posix.normalize(posix.join(base, '../'.repeat(Math.max(0, leading - 1)), spec.slice(leading).replaceAll('.', '/')));
    candidates.push(prefix + '.py', prefix + '/__init__.py');
  } else {
    const prefix = posix.normalize(posix.join(base, spec));
    candidates.push(prefix, prefix.replace(/\.[cm]?js$/, '.ts'));
    for (const extension of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']) candidates.push(prefix + extension, prefix + '/index' + extension);
  }
  return candidates.find((entry) => entry !== path && paths.has(entry)) ?? null;
}

function cycles(graph) {
  const active = new Map();
  const done = new Set();
  const found = new Map();
  const route = [];
  function visit(path) {
    if (active.has(path)) {
      const group = route.slice(active.get(path)).sort();
      found.set(group.join('\0'), group);
      return;
    }
    if (done.has(path)) return;
    active.set(path, route.length);
    route.push(path);
    for (const next of graph.get(path) ?? []) visit(next);
    route.pop();
    active.delete(path);
    done.add(path);
  }
  for (const path of graph.keys()) visit(path);
  return [...found.values()];
}

async function inspect({files, dirty, sources, head, kind, partial, formatting, recovery}) {
  const findings = [];
  const deps = [];
  const functions = new Map();
  const imports = new Map();
  const tests = Object.create(null);
  const assertions = Object.create(null);
  const supportedPaths = new Set([...sources.keys()].filter(supported));
  const caution = new Set();
  for (const [path, source] of sources) {
    try {
      if (!supported(path)) {
        for (const dependency of dependencies(path, source.toString('utf8'))) deps.push(path + ' → ' + dependency);
        continue;
      }
      const key = posix.extname(path) + ':' + files[path];
      let parsed = qualityCache.get(key);
      if (!parsed) {
        parsed = await analyzeFile(path, source.toString('utf8'));
        if (qualityCache.size >= 1800) qualityCache.delete(qualityCache.keys().next().value);
        qualityCache.set(key, parsed);
      }
      findings.push(...parsed.findings.map((item) => ({...item, path})));
      tests[path] = parsed.tests;
      if (parsed.tests.length || isTest(path)) assertions[path] = parsed.assertions;
      imports.set(path, parsed.imports.map((spec) => candidateImports(path, spec, supportedPaths)).filter(Boolean));
      for (const fn of parsed.functions) {
        if (!fn.signature) continue;
        const group = functions.get(fn.signature) ?? [];
        group.push({path, line: fn.line});
        functions.set(fn.signature, group);
      }
    } catch {
      caution.add(path);
    }
  }
  for (const [hash, group] of functions) {
    if (group.length < 2) continue;
    for (const item of group.slice(0, 30)) findings.push({...item, code: 'duplicate-body', evidence: hash, value: group.length});
  }
  for (const group of cycles(imports)) {
    findings.push({code: 'dependency-cycle', path: group[0], line: 1, evidence: digest(group.join('\0')), related: group});
  }
  return {at: Date.now(), files, head, kind, dirty, dependencies: sortUnique(deps), tests, assertions, findings, formatting, recovery,
    partial: partial || caution.size > 0, skipped: [...caution].slice(0, 50)};
}

export async function makeCheckpoint(db, options, {select = false} = {}) {
  if (typeof options.goal !== 'string' || typeof options.criteria !== 'string' ||
    !options.goal.trim() || !options.criteria.trim() || options.goal.length > 4000 || options.criteria.length > 4000) {
    throw Error('Enter a task goal and acceptance criteria (up to 4,000 characters each).');
  }
  const root = physicalPath(options.root);
  const previous = readPolicy(db).root;
  if (!root || (!select && physicalPath(previous) !== root)) throw Error('Choose this workspace before capturing its checkpoint.');
  if (select && physicalPath(previous) === root && get(db, 'checkpoint')) return false;
  const {allowed, forbidden, maxFiles, maxDeps} = options.scope ?? {};
  const overrides = {allowed: allowed ?? [], forbidden: forbidden ?? [], maxFiles: maxFiles ?? 0, maxDeps: maxDeps ?? 1000};
  const scope = mergedPolicy({}, overrides);
  const {recovery, ...baseline} = await inspect(capture(root, options.includeRecovery === true));
  transaction(db, () => {
    const selected = readPolicy(db).root;
    if (selected !== previous || physicalPath(root) !== root) throw Error('Workspace changed while taking the checkpoint.');
    if (select && physicalPath(selected) !== root) {
      clearSavedFolder(db);
      savePolicy(db, {root, allowed: [], forbidden: [], authorizeRepeat: false, authorizeScope: false, authorizeInterrupt: false,
        authorizeTestIntegrity: false, authorizeRetryGuard: false});
      if (get(db, 'installation')?.tasks) {
        db.prepare('DELETE FROM kv WHERE key=?').run('hook-seen-' + readPolicy(db).claudeHookId);
      } else {
        put(db, 'hook-usage', null);
        db.prepare('DELETE FROM kv WHERE key LIKE ?').run('hook-seen-%');
      }
      logEvent(db, {event: 'workspace', code: 'selected'});
    } else if (selected !== root) {
      savePolicy(db, {root});
      const sessions = get(db, 'managed-threads', []);
      if (sessions.some((session) => session.root === selected)) {
        put(db, 'managed-threads', sessions.map((session) => session.root === selected ? {...session, root} : session));
      }
    }
    if (select) put(db, 'watch', true);
    put(db, 'checkpoint', {root, goal: options.goal.trim(), criteria: options.criteria.trim(), ...baseline});
    put(db, 'checkpoint-scope', scope);
    put(db, 'recovery', recovery ? {...recovery, at: baseline.at, head: baseline.head} : null);
    put(db, 'recovery-summary', recovery ? {files: recovery.files.length, omitted: recovery.omitted} : null);
    for (const key of ['check', 'verification', 'acceptance', 'test-exception']) put(db, key, null);
    put(db, 'task-progress', {at: baseline.at, kind: baseline.kind, dirty: baseline.dirty.length, changed: 0, lastChange: baseline.at,
      partial: baseline.partial, findings: 0, revision: null});
    logEvent(db, {event: 'checkpoint', code: 'baseline', details: {files: Object.keys(baseline.files).length, partial: baseline.partial}});
  });
  return baseline.at;
}

export function revision(directory) {
  const root = physicalPath(directory);
  if (!root) throw Error('The workspace is unavailable.');
  const {files, head, dirty, partial} = capture(root);
  return {key: digest(JSON.stringify([files, head, dirty])), partial};
}

function validRecoveryPath(path) {
  return typeof path === 'string' && !/[\\:\x00-\x1f]/.test(path) && path.split('/').every((part) =>
    part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

export function exportRecovery(db, parent) {
  const recovery = get(db, 'recovery');
  if (!recovery?.files?.length) throw Error('Create a checkpoint with recovery enabled first.');
  const directory = mkdtempSync(join(parent, 'Bgent-recovery-'));
  const files = join(directory, 'files');
  mkdirSync(files, {mode: 0o700});
  const manifest = {checkpointAt: recovery.at, baseCommit: recovery.head, omitted: recovery.omitted, files: []};
  for (const entry of recovery.files) {
    if (!validRecoveryPath(entry.path)) throw Error('Invalid path in recovery copy.');
    const bytes = Buffer.from(entry.bytes, 'base64');
    if (digest(bytes) !== entry.hash) throw Error('Recovery content failed integrity verification.');
    const target = join(files, ...entry.path.split('/'));
    mkdirSync(dirname(target), {recursive: true, mode: 0o700});
    writeFileSync(target, bytes, {flag: 'wx', mode: 0o600});
    manifest.files.push({path: entry.path, sha256: entry.hash});
  }
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  logEvent(db, {event: 'checkpoint', code: 'recovery-exported', details: {files: manifest.files.length, omitted: recovery.omitted}});
  return {directory, files: manifest.files.length, omitted: recovery.omitted};
}

export async function checkWorkspace(db, {background = false} = {}) {
  const policy = readPolicy(db);
  const baseline = get(db, 'checkpoint');
  const scope = get(db, 'checkpoint-scope');
  const root = physicalPath(baseline?.root);
  if (!root || physicalPath(policy.root) !== root) throw Error('Capture a checkpoint for the selected workspace first.');
  const input = capture(root);
  if (input.kind !== (baseline.kind ?? 'git')) throw Error('Folder tracking changed. Create a new checkpoint.');
  const revisionKey = digest(JSON.stringify([input.files, input.head, input.dirty]));
  const rulesKey = digest(JSON.stringify([policy.allowed, policy.forbidden, policy.maxFiles, policy.maxDeps, scope]));
  const old = get(db, 'check');
  // A background poll still hashes files. Only reuse a complete analysis under the same rules.
  if (background && !input.partial && !old?.partial && old?.revision === revisionKey && old.rulesKey === rulesKey) {
    const refreshed = {...old, at: Date.now()};
    put(db, 'check', refreshed);
    return refreshed;
  }
  const current = await inspect(input);
  if (physicalPath(readPolicy(db).root) !== root || get(db, 'checkpoint')?.at !== baseline.at) {
    throw Error('Checkpoint changed while scanning.');
  }
  const changed = sortUnique([...Object.keys(current.files), ...Object.keys(baseline.files)])
    .filter((path) => baseline.files[path] !== current.files[path]);
  const previous = new Map();
  const identity = (item) => JSON.stringify([item.path, item.code, item.evidence]);
  for (const item of baseline.findings) previous.set(identity(item), (previous.get(identity(item)) ?? 0) + 1);
  const findings = current.findings.filter((item) => {
    const key = identity(item);
    const remaining = previous.get(key) ?? 0;
    if (remaining) previous.set(key, remaining - 1);
    return remaining === 0;
  });
  const addedDependencies = current.dependencies.filter((name) => !baseline.dependencies.includes(name));
  const formatOnly = changed.filter((path) => current.formatting[path] &&
    current.formatting[path] === baseline.formatting?.[path]);
  if (formatOnly.length >= 3) findings.push({code: 'review-format-churn', path: formatOnly[0], value: formatOnly.length});
  const index = new Set(changed);
  for (const path of changed) {
    if (!comparePaths(path, policy) || (scope && !comparePaths(path, scope))) findings.push({code: 'scope', path});
    if (baseline.dirty.includes(path)) findings.push({code: 'existing-user-change', path});
    if (!current.files[path] && isTest(path)) findings.push({code: 'test-file-removed', path});
    if (/(?:^|\/)(?:licen[cs]e[^/]*|tsconfig[^/]*\.json|eslint\.config\.[^/]+|[^/]+\.sql)$/i.test(path)) findings.push({code: 'review-sensitive-change', path});
  }
  for (const [path, items] of Object.entries(baseline.tests)) {
    if (!index.has(path) || !current.files[path] || !items.length || !Object.hasOwn(current.tests, path)) continue;
    if (items.some((item) => !current.tests[path].includes(item))) findings.push({code: 'review-removed-test', path});
  }
  for (const [path, items] of Object.entries(baseline.assertions ?? {})) {
    if (!index.has(path) || !items.length || !Object.hasOwn(current.assertions, path)) continue;
    if (items.some((item) => !current.assertions[path].includes(item))) findings.push({code: 'review-assertion-change', path});
  }
  const fileLimit = Math.min(policy.maxFiles || Infinity, scope?.maxFiles || Infinity);
  const dependencyLimit = Math.min(policy.maxDeps, scope?.maxDeps ?? Infinity);
  if (changed.length > fileLimit) findings.push({code: 'file-budget', value: changed.length});
  if (addedDependencies.length > dependencyLimit) findings.push({code: 'dependency-budget', value: addedDependencies.length});
  const report = {
    at: current.at, changed, addedDependencies, findings: findings.slice(0, 300), count: findings.length,
    unresolved: countReviewFindings(findings),
    partial: baseline.partial || current.partial, skipped: current.skipped,
    revision: revisionKey, rulesKey,
  };
  if (old?.revision !== report.revision) put(db, 'acceptance', null);
  const priorProgress = get(db, 'task-progress');
  put(db, 'task-progress', {at: baseline.at, kind: current.kind, dirty: baseline.dirty.length, changed: changed.length,
    lastChange: old?.revision === report.revision ? (priorProgress?.lastChange ?? report.at) : report.at,
    partial: report.partial, findings: report.count, revision: report.revision});
  put(db, 'check', report);
  if (old?.revision !== report.revision || old?.count !== report.count) {
    logEvent(db, {event: 'workspace-scan', code: report.count ? 'findings' : 'scan-completed',
      details: {files: changed.length, findings: report.count, partial: report.partial}});
  }
  return report;
}

