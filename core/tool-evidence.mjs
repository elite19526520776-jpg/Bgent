import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { absoluteFile, git, regularFile } from './git.mjs';
import { digest } from './store.mjs';

// The advisory matcher below also sees flags, shell chains and redirections.
// A denial is only safe to consider for a standalone test invocation.
const standaloneTests = new Set(['npm test', 'pnpm test', 'yarn test', 'pytest',
  'python -m pytest', 'python3 -m pytest', 'cargo test', 'node --test']);

export function comparePaths(path, {allowed, forbidden}) {
  if (path === '[outside workspace]') return false;
  const normalize = (entry) => {
    const normalized = entry.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const target = normalize(path);
  const matches = (entry) => {
    const rule = normalize(entry);
    return rule === '.' || target === rule || target.startsWith(rule + '/');
  };
  return !forbidden.some(matches) && (!allowed.length || allowed.some(matches));
}

export function editPaths(command, root, cwd) {
  if (typeof command !== 'string' || !command.trimStart().startsWith('*** Begin Patch')) return [];
  const edits = [...command.matchAll(/^\*\*\* (?:Add File: |Update File: |Delete File: |Move to: )([^\r\n]+)\r?$/gm)];
  return [...new Set(edits.flatMap((match) => {
    const file = absoluteFile(root, cwd, match[1]);
    return file ? [file.path, file.canonicalPath] : ['[outside workspace]'];
  }))];
}

export function operation(value, root, cwd, agent = 'codex') {
  if (agent === 'claude-code' && value.tool_name === 'Read') {
    const input = value.tool_input;
    if (!input || input.offset != null || input.limit != null || input.pages != null) return null;
    const file = regularFile(root, cwd, input.file_path, 64 * 1024);
    return file ? {kind: 'read', target: file.target, fingerprint: digest('Read\0' + file.canonicalPath)} : null;
  }
  const command = value.tool_input?.command;
  if (value.tool_name !== 'Bash' || typeof command !== 'string' || command.length > 1000) return null;
  const match = /^(?:cat|Get-Content)(?: -LiteralPath)? ([-.\w/\\]+|"[- .\w/\\]+"|'[- .\w/\\]+')$/i.exec(command.trim());
  const input = match?.[1]?.replace(/^['"]|['"]$/g, '');
  const file = input && !input.startsWith('-') && regularFile(root, cwd, input, 64 * 1024);
  const fingerprint = digest(command);
  if (file) return {kind: 'read', target: file.target, fingerprint};
  if (/^(?:npm test\b|pnpm test\b|yarn test\b|pytest\b|python(?:3)? -m pytest\b|cargo test\b|node --test\b)/.test(command)) {
    const standalone = standaloneTests.has(command) &&
      Object.keys(value.tool_input).every((key) => ['command', 'timeout', 'description'].includes(key));
    return {kind: 'test', standalone};
  }
  if (/^(?:rg|git (?:diff|status|log)|ls|Get-ChildItem|npm (?:install|ci)|pnpm install|cargo check)(?: |$)/i.test(command)) {
    return {kind: 'local', fingerprint};
  }
  return null;
}

export function toolResult(response) {
  const code = response?.exit_code ?? response?.exitCode;
  const output = response?.output ?? response?.text;
  if (Number.isInteger(code) && typeof output === 'string') return {code, output};
  if (typeof response !== 'string') return null;
  const match = /^(?:Chunk ID:[^\r\n]*\r?\n)?(?:Wall time:[^\r\n]*\r?\n)?(?:Process exited with code|Exit code:)\s*(-?\d+)[^\S\r\n]*\r?\n(?:Original token count:[^\r\n]*\r?\n)?(?:(?:Final )?[Oo]utput:\r?\n)?/.exec(response);
  if (match) return {code: Number(match[1]), output: response.slice(match[0].length)};
  return null;
}

export const readTextDigest = (text) => digest(text.replace(/\r\n/g, '\n').replace(/\n$/, ''));

export function errorFingerprint(text) {
  const stable = text.split(/\r?\n/).filter((line) => !/^\s*(?:Duration|Wall time|Chunk ID|Original token count|Finished in)\b/i.test(line))
    .join('\n').trim().slice(-3000);
  return stable ? digest(stable) : '';
}

// Never promote a normalized error suffix or an inferred exit code to a denial.
export function failedTestDigest(value, result) {
  const response = value.tool_response;
  if (!result || result.code < 1 || result.code >= 124 || !result.output.trim() ||
    value.is_interrupt || value.status === 'cancelled' || response?.inferredExit || response?.interrupted ||
    response?.timed_out || response?.timedOut || response?.truncated || response?.signal ||
    /\uFFFD|\b(?:truncated|timed out|cancelled|canceled)\b/i.test(result.output)) return null;
  return digest(JSON.stringify([result.code, result.output]));
}

export function workspaceFingerprint(root) {
  if (!existsSync(join(root, '.git')) || git(root, ['rev-parse', '--show-prefix'], {timeout: 350}).trimEnd()) {
    throw Error('Test retry protection requires a Git root.');
  }
  // Include HEAD even for a clean tree. Pin the diff to that same revision.
  const status = git(root, ['status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind',
    '--no-renames', '--ignore-submodules=none', '--untracked-files=all'], {timeout: 350, maxBuffer: 128 * 1024});
  const entries = status.split('\0');
  const head = /^# branch\.oid ([a-f0-9]{40,64})\0/.exec(status)?.[1];
  if (!head || status.includes('\uFFFD') || entries.some((entry) => /^(?:u |1 .. S)/.test(entry))) {
    throw Error('Workspace evidence is incomplete.');
  }
  const changed = git(root, ['diff', '--no-ext-diff', '--no-textconv', '--binary', head, '--'], {timeout: 350, maxBuffer: 512 * 1024});
  if (changed.includes('\uFFFD')) throw Error('Workspace diff could not be decoded.');
  const hash = createHash('sha256').update(status).update(changed);
  const untracked = entries.filter((line) => line.startsWith('? '));
  if (untracked.length > 60) throw Error('Workspace evidence is incomplete.');
  for (const line of untracked) {
    const file = regularFile(root, root, line.slice(2), 64 * 1024);
    if (!file) throw Error('Untracked file evidence is incomplete.');
    hash.update(line).update(readFileSync(file.target));
  }
  return hash.digest('hex');
}

