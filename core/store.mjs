import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { physicalPath } from './git.mjs';

const defaults = {
  mode: 'observe', paused: false, authorizeRepeat: false, authorizeRetryGuard: false, authorizeScope: false, authorizeTestIntegrity: false,
  authorizeInterrupt: false, root: '', hookId: '', claudeHookId: '', antigravityHookId: '', repeat: 3, failures: 3, maxInterventions: 1,
  cooldownSeconds: 90, allowed: [], forbidden: [], maxFiles: 20, maxDeps: 2,
  reserve: 0, maxTokens: 0, maxRequests: 0, maxMinutes: 0, dailyTokens: 0, weeklyTokens: 0,
  language: 'system',
};

export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function taskId(session, turn) {
  return digest(session + ':' + turn).slice(0, 16);
}

export function openStore(file, { existing = false } = {}) {
  if (!existing) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=220; PRAGMA trusted_schema=OFF;');
    if (!existing) db.exec('PRAGMA journal_mode=WAL;');
    db.exec(
      'CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS events (' +
      'id INTEGER PRIMARY KEY, at INTEGER NOT NULL, source TEXT NOT NULL, event TEXT NOT NULL,' +
      'session TEXT NOT NULL, turn TEXT NOT NULL, code TEXT NOT NULL,' +
      'fingerprint TEXT NOT NULL, state TEXT NOT NULL, ident TEXT NOT NULL, details TEXT NOT NULL);' +
      'CREATE INDEX IF NOT EXISTS events_context ON events(session,turn,event,code,id);' +
      'CREATE INDEX IF NOT EXISTS events_identity ON events(session,turn,event,ident);' +
      'CREATE INDEX IF NOT EXISTS events_action ON events(turn,code);' +
      'CREATE INDEX IF NOT EXISTS events_revision ON events(session,event,fingerprint,state,id);' +
      'CREATE TRIGGER IF NOT EXISTS trim_events AFTER INSERT ON events WHEN new.id % 100 = 0 ' +
      'BEGIN DELETE FROM events WHERE id <= new.id - 10000; END;' +
      'CREATE TABLE IF NOT EXISTS managed_usage (' +
      'turn TEXT PRIMARY KEY, at INTEGER NOT NULL, tokens INTEGER NOT NULL, details TEXT NOT NULL);'
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function get(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
}

export function put(db, key, value) {
  db.prepare('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify(value));
}

export function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function readPolicy(db) {
  return { ...defaults, ...get(db, 'policy', {}) };
}

const ranges = {
  repeat: [2, 12], failures: [2, 12], maxInterventions: [0, 5], cooldownSeconds: [15, 3600],
  maxFiles: [0, 10000], maxDeps: [0, 1000], reserve: [0, 99], maxTokens: [0, 100_000_000],
  maxRequests: [0, 10000], maxMinutes: [0, 1440], dailyTokens: [0, 100_000_000], weeklyTokens: [0, 500_000_000],
};

export function mergedPolicy(base, patch) {
  const next = {...base};
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(defaults, key)) continue;
    if (key === 'mode' && !['observe', 'balanced', 'strict'].includes(value)) throw Error('Invalid protection mode.');
    if (key === 'language' && !['system', 'zh', 'en'].includes(value)) throw Error('Invalid language.');
    if (typeof defaults[key] === 'boolean' && typeof value !== 'boolean') throw Error('Invalid toggle: ' + key);
    if (ranges[key] && (!Number.isSafeInteger(value) || value < ranges[key][0] || value > ranges[key][1])) {
      throw Error('Invalid threshold: ' + key);
    }
    if (typeof defaults[key] === 'string' && (typeof value !== 'string' || value.length > 4096)) {
      throw Error('Invalid text: ' + key);
    }
    if (Array.isArray(defaults[key]) && (!Array.isArray(value) || value.length > 100 ||
      value.some((v) => typeof v !== 'string' || !v || v.length > 4096 || /[\x00-\x1f]/.test(v) ||
        /^[\\/]|^[a-z]:/i.test(v) || v.split(/[\\/]/).includes('..')))) {
      throw Error('Invalid path list: ' + key);
    }
    next[key] = value;
  }
  return next;
}

export function savePolicy(db, patch) {
  const next = mergedPolicy(readPolicy(db), patch);
  if (Object.hasOwn(patch, 'root') && next.root) next.root = physicalPath(next.root) ?? next.root;
  put(db, 'policy', next);
  return next;
}

// Run in the same transaction as the connection change. Keep checkpoint bytes
// in SQLite without loading recovery data into the renderer or rewriting files.
const retainedKeys = ['checkpoint', 'checkpoint-scope', 'recovery', 'recovery-summary', 'task-progress'];

export function useTaskMonitor(db) {
  const installation = get(db, 'installation');
  const policy = readPolicy(db);
  if (!installation || !policy.hookId) throw Error('Connect Codex first.');
  if (policy.root) {
    clearSavedFolder(db);
    put(db, 'saved-folder', {root: policy.root, allowed: policy.allowed, forbidden: policy.forbidden, watch: get(db, 'watch', false)});
    const move = db.prepare('UPDATE OR REPLACE kv SET key=? WHERE key=?');
    for (const key of retainedKeys) move.run('saved-' + key, key);
    for (const key of ['check', 'verification', 'acceptance', 'test-exception']) put(db, key, null);
    savePolicy(db, {root: '', allowed: [], forbidden: [], authorizeRepeat: false, authorizeScope: false,
      authorizeInterrupt: false, authorizeTestIntegrity: false, authorizeRetryGuard: false});
  }
  put(db, 'watch', false);
  put(db, 'installation', {...installation, tasks: true});
  logEvent(db, {event: 'hooks', code: 'task-monitor'});
}

export function clearSavedFolder(db) {
  const remove = db.prepare('DELETE FROM kv WHERE key=?');
  for (const key of ['folder', ...retainedKeys]) remove.run('saved-' + key);
}

export function restoreFolder(db) {
  return transaction(db, () => {
    const saved = get(db, 'saved-folder');
    if (!saved || readPolicy(db).root || physicalPath(saved.root) !== saved.root) throw Error('Saved folder is unavailable.');
    savePolicy(db, {root: saved.root, allowed: saved.allowed, forbidden: saved.forbidden,
      authorizeRepeat: false, authorizeScope: false, authorizeInterrupt: false, authorizeTestIntegrity: false, authorizeRetryGuard: false});
    const move = db.prepare('UPDATE OR REPLACE kv SET key=? WHERE key=?');
    for (const key of retainedKeys) move.run(key, 'saved-' + key);
    put(db, 'watch', saved.watch);
    clearSavedFolder(db);
    logEvent(db, {event: 'workspace', code: 'selected'});
    return true;
  });
}

export function logEvent(db, {source = 'local', event, session = '', turn = '', code = '', fingerprint = '', state = '', ident = '', details = {}}) {
  db.prepare('INSERT INTO events(at,source,event,session,turn,code,fingerprint,state,ident,details) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(Date.now(), source, event, session, turn, code, fingerprint, state, ident, JSON.stringify(details));
}

export function snapshot(db) {
  // Structured cloning preserves keys whose value is undefined. Omit the
  // internal IDs entirely so saving the form sends only editable preferences.
  const {hookId, claudeHookId, antigravityHookId, ...policy} = readPolicy(db);
  const install = get(db, 'installation');
  const claude = get(db, 'claude-installation');
  const gravity = get(db, 'antigravity-installation');
  const events = db.prepare('SELECT id,at,source,event,session,turn,code,details FROM events ORDER BY id DESC LIMIT 100')
    .all().map((row) => ({...row, details: JSON.parse(row.details)}));
  const totals = db.prepare('SELECT source,event,code,COUNT(*) AS count FROM events GROUP BY source,event,code').all();
  const check = get(db, 'check');
  const checkpoint = get(db, 'checkpoint');
  const history = db.prepare('SELECT turn,at,tokens,details FROM managed_usage ORDER BY at DESC LIMIT 30').all()
    .map((row) => ({...row, details: JSON.parse(row.details)}));
  return {
    policy, events, totals, check, history, savedFolder: get(db, 'saved-folder')?.root ?? '',
    checkpoint: checkpoint && {
      at: checkpoint.at, root: checkpoint.root, kind: checkpoint.kind ?? 'git', goal: checkpoint.goal, criteria: checkpoint.criteria,
      dirty: checkpoint.dirty, count: Object.keys(checkpoint.files).length, partial: checkpoint.partial,
      scope: get(db, 'checkpoint-scope'),
    },
    install: install && {path: install.path, backup: install.backup, version: install.version, events: install.events, tasks: !!install.tasks},
    tasks: install?.tasks ? get(db, 'codex-tasks', []) : [],
    listener: install ? get(db, 'hook-seen-' + hookId) : null,
    claudeInstall: claude && {path: claude.path, backup: claude.backup, events: claude.events, tasks: !!claude.tasks},
    claudeTasks: claude?.tasks ? get(db, 'claude-code-tasks', []) : [],
    claudeListener: claude ? get(db, 'hook-seen-' + claudeHookId) : null,
    gravityInstall: gravity && {path: gravity.path, backup: gravity.backup, events: gravity.events, tasks: !!gravity.tasks},
    gravityTasks: gravity?.tasks ? get(db, 'antigravity-tasks', []) : [],
    gravityListener: gravity ? get(db, 'hook-seen-' + antigravityHookId) : null,
    latestHookUsage: get(db, 'hook-usage'),
    verification: get(db, 'verification'),
    acceptance: get(db, 'acceptance'),
    progress: get(db, 'task-progress'),
    recovery: get(db, 'recovery-summary'),
    watch: get(db, 'watch', false),
  };
}

