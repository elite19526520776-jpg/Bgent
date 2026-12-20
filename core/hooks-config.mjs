import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HOOK_EVENTS } from './policy.mjs';

const bare = (value) => value && typeof value === 'object' && !Array.isArray(value);
const ownHandler = (a, b) => a.type === 'command' && a.command === b.command &&
  (a.commandWindows ?? '') === (b.commandWindows ?? '');
const localStat = (path) => {
  try { return lstatSync(path); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

export function mergeHooks(config, handlers, events, action) {
  if (!bare(config) || (config.hooks !== undefined && !bare(config.hooks))) throw Error('Invalid hooks.json structure.');
  const merged = structuredClone(config);
  merged.hooks ??= {};
  for (const event of events) {
    const groups = merged.hooks[event] ?? [];
    if (!Array.isArray(groups) || groups.some((group) => !bare(group) || !Array.isArray(group.hooks) ||
      group.hooks.some((handler) => !bare(handler)))) throw Error('Invalid existing hook group: ' + event);
    const remaining = groups.flatMap((group) => {
      const hooks = group.hooks.filter((entry) => !handlers.some((owned) => ownHandler(entry, owned)));
      return hooks.length || group.hooks.length === 0 ? [{...group, hooks}] : [];
    });
    if (action === 'install') remaining.push({hooks: handlers});
    if (remaining.length) merged.hooks[event] = remaining;
    else delete merged.hooks[event];
  }
  return merged;
}

// Antigravity uses named definitions at the top level, with direct handlers
// for lifecycle events and matcher groups for tools.
function gravityDefinition(handler) {
  return {
    SessionStart: [handler], PreInvocation: [handler], PostInvocation: [handler], Stop: [handler],
    PreToolUse: [{matcher: '*', hooks: [handler]}], PostToolUse: [{matcher: '*', hooks: [handler]}],
  };
}

function mergeGravity(config, handler, action, previous) {
  if (!bare(config)) throw Error('Expected an Antigravity hooks object.');
  const next = {...config};
  if (Object.hasOwn(next, 'Bgent')) {
    const owned = previous ?? handler;
    const {enabled, ...existing} = next.Bgent ?? {};
    if (!isDeepStrictEqual(existing, gravityDefinition(owned))) {
      throw Error('The Antigravity entry named Bgent has been customized. Review hooks.json before continuing.');
    }
    delete next.Bgent;
  }
  if (action === 'install') next.Bgent = gravityDefinition(handler);
  return next;
}

export function configureHooks(path, handlers, events, action, previous, removedEvents = [], agent = 'codex') {
  mkdirSync(dirname(path), {recursive: true, mode: 0o700});
  const lock = path + '.bgent.lock';
  const fd = openSync(lock, 'wx', 0o600);
  const tmp = join(dirname(path), '.' + basename(path) + '.bgent-' + randomUUID());
  try {
    const stat = localStat(path);
    if (stat) {
      if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('Hooks file must be a regular file no larger than 1 MiB.');
    }
    const before = stat ? readFileSync(path) : null;
    const incoming = before ? JSON.parse(before.toString('utf8').replace(/^\uFEFF/, '')) : {};
    const cleaned = agent !== 'antigravity' && previous && action === 'install' ?
      mergeHooks(incoming, [previous], [...events, ...removedEvents], 'remove') : incoming;
    const merged = agent === 'antigravity' ? mergeGravity(incoming, handlers[0], action, previous) :
      mergeHooks(cleaned, handlers, events, action);
    if (JSON.stringify(incoming) === JSON.stringify(merged) || (!before && action === 'remove')) {
      return {changed: false, backup: null};
    }
    const backup = before ? path + '.bgent-backup-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8) : null;
    if (backup) writeFileSync(backup, before, {flag: 'wx', mode: 0o600});
    writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    const after = localStat(path);
    if (Boolean(stat) !== Boolean(after) || (before && (!after.isFile() || !readFileSync(path).equals(before)))) {
      throw Error('Hooks file changed while merging. Refresh and retry.');
    }
    renameSync(tmp, path);
    return {changed: true, backup};
  } finally {
    closeSync(fd);
    for (const file of [tmp, lock]) {
      try { unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}

export function installationHealthy(installation) {
  if (!installation) return false;
  try {
    const info = lstatSync(installation.path);
    if (!info.isFile() || info.size > 1024 * 1024) return false;
    const config = JSON.parse(readFileSync(installation.path, 'utf8').replace(/^\uFEFF/, ''));
    if (installation.agent === 'antigravity') {
      const {enabled, ...definition} = config.Bgent ?? {};
      return enabled !== false && isDeepStrictEqual(definition, gravityDefinition(installation.handler));
    }
    if (installation.agent === 'claude-code' && config.disableAllHooks === true) return false;
    return installation.events.every((event) => config.hooks[event]?.some((group) =>
      group.hooks?.some((handler) => ownHandler(handler, installation.handler))));
  } catch { return false; }
}

export function supportedEvents(version) {
  const observed = /(?:^|\s)0\.(\d+)\.(\d+)/.exec(version);
  if (!observed) return [];
  if (+observed[1] >= 174) return HOOK_EVENTS;
  if (+observed[1] >= 128) return ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'];
  return [];
}

export function makeHandler(executable, script, database, identity, gitExe, electron = true, platform = process.platform, agent = 'codex') {
  // Windows PowerShell drops empty native arguments. A non-absolute sentinel
  // keeps the agent argument in place and is ignored by setGitBinary.
  const strings = [executable, '--disable-warning=ExperimentalWarning', script, database, identity, gitExe || '-'];
  if (agent !== 'codex') strings.push(agent);
  if (strings.some((part) => /[\x00-\x1f]/.test(part))) throw Error('Hook arguments contain unsupported control characters.');
  const quoteShell = (part) => "'" + part.replaceAll("'", "'\\''") + "'";
  const command = (electron ? 'ELECTRON_RUN_AS_NODE=1 ' : '') + strings.map(quoteShell).join(' ');
  const handler = {type: 'command', command, timeout: 3, statusMessage: 'Bgent'};
  if (agent === 'antigravity') {
    delete handler.statusMessage;
    if (platform === 'win32') {
      if (strings.some(part => /[%!"]/.test(part))) throw Error('Antigravity needs paths without %, ! or double quotes on Windows.');
      handler.command = (electron ? 'set "ELECTRON_RUN_AS_NODE=1" && ' : '') +
        strings.map(part => '"' + part + '"').join(' ');
    }
    return handler;
  }
  if (platform === 'win32') {
    const quotePs = (part) => "'" + part.replaceAll("'", "''") + "'";
    handler.commandWindows = (electron ? "$env:ELECTRON_RUN_AS_NODE='1'; " : '') +
      '$OutputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding=$OutputEncoding; ' +
      '$input | & ' + strings.map(quotePs).join(' ');
  }
  if (agent === 'claude-code' && platform === 'win32') {
    handler.command = handler.commandWindows;
    handler.shell = 'powershell';
    delete handler.commandWindows;
  }
  return handler;
}

