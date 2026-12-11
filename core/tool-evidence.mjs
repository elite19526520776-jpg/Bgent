import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { absoluteFile, git, regularFile } from './git.mjs';
import { digest } from './store.mjs';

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
    return {kind: 'test', fingerprint};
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

export function workspaceFingerprint(root) {
  const status = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {timeout: 350, maxBuffer: 128 * 1024});
  const changed = git(root, ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--'], {timeout: 350, maxBuffer: 512 * 1024});
  const hash = createHash('sha256').update(status).update(changed);
  const untracked = status.split('\0').filter((line) => line.startsWith('?? '));
  if (untracked.length > 60) throw Error('Workspace evidence is incomplete.');
  for (const line of untracked) {
    const file = regularFile(root, root, line.slice(3), 64 * 1024);
    if (!file) throw Error('Untracked file evidence is incomplete.');
    hash.update(line).update(readFileSync(file.target));
  }
  return hash.digest('hex');
}

