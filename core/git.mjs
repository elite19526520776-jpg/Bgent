import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep, extname, win32 } from 'node:path';

export function locate(name) {
  // Windows npm shims without an extension are shell scripts, not native executables.
  const candidate = process.platform === 'win32' ? name + '.exe' : name;
  const path = process.env.PATH ?? Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  const directories = path.split(delimiter);
  if (name === 'git' && process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
      if (base) directories.push(join(base, 'Git', 'cmd'), join(base, 'Programs', 'Git', 'cmd'));
    }
  }
  for (const directory of directories) {
    const clean = directory.replace(/^"|"$/g, '');
    if (!isAbsolute(clean)) continue;
    const executable = resolve(clean, candidate);
    try { if (statSync(executable).isFile()) return executable; } catch {}
  }
  return null;
}

export let gitBinary = locate('git');
export function setGitBinary(path) {
  if (path && isAbsolute(path)) gitBinary = path;
}
const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));

export function git(cwd, args, {timeout = 3500, maxBuffer = 4_000_000} = {}) {
  if (!gitBinary) throw Error('Git executable was not found in PATH.');
  const run = spawnSync(gitBinary, ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', ...args], {
    cwd, timeout, maxBuffer, encoding: 'utf8', windowsHide: true,
    env: {...gitEnv(), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0'},
  });
  if (run.error || run.status !== 0) throw Error(run.error?.message ?? run.stderr.trim() ?? 'Git failed.');
  return run.stdout;
}

export function repoRoot(directory) {
  return realpathSync.native(git(realpathSync.native(directory), ['rev-parse', '--show-toplevel']).trimEnd());
}

export function physicalPath(path) {
  if (!path) return null;
  try { return realpathSync.native(path); } catch { return null; }
}

export function sameWorkspacePath(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  const physical = physicalPath(left);
  return physical !== null && physical === physicalPath(right);
}

export function inside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

export function absoluteFile(root, cwd, candidate) {
  if (typeof candidate !== 'string' || !candidate || candidate.length > 4096 ||
    /[\x00-\x1f]/.test(candidate) || /^\\\\[?.]\\/.test(candidate) ||
    (!isAbsolute(candidate) && win32.isAbsolute(candidate)) || (sep === '/' && candidate.startsWith('//'))) return null;
  let target = resolve(cwd, candidate);
  if (!inside(root, target)) {
    if (!isAbsolute(candidate) || target.startsWith('\\\\') || candidate.split(sep === '/' ? '/' : /[\\/]/).includes('..')) return null;
    // Accept an alternate spelling of the workspace root, such as macOS /var.
    // A link directly to a file or subdirectory does not establish that root.
    for (let parent = dirname(target); parent !== dirname(parent); parent = dirname(parent)) {
      if (physicalPath(parent) !== root) continue;
      target = resolve(root, relative(parent, target));
      break;
    }
    if (!inside(root, target)) return null;
  }
  const path = relative(root, target);
  if (!path) return null;
  let current = target;
  while (true) {
    try {
      lstatSync(current);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' || current === root) return null;
      current = dirname(current);
    }
  }
  const resolved = physicalPath(current);
  if (!resolved || !inside(root, resolved)) return null;
  const canonical = resolve(resolved, relative(current, target));
  return {target, path: path.split(sep).join('/'), canonicalPath: relative(root, canonical).split(sep).join('/')};
}

export function regularFile(root, cwd, candidate, maxBytes) {
  const file = absoluteFile(root, cwd, candidate);
  if (!file) return null;
  try {
    const info = lstatSync(file.target);
    return info.isFile() && info.size <= maxBytes ? file : null;
  } catch {
    return null;
  }
}

export function runCheck(cwd, executable, args, timeout = 120_000) {
  if (!isAbsolute(executable) || !Array.isArray(args) || args.length > 80 ||
    args.some((arg) => typeof arg !== 'string' || arg.length > 8192 || arg.includes('\0')) ||
    (process.platform === 'win32' && !['.exe', '.com'].includes(extname(executable).toLowerCase()))) {
    throw Error('Provide an absolute executable path and an argv array. Windows needs an .exe or .com.');
  }
  return new Promise((resolveResult) => {
    const at = Date.now();
    const child = spawn(executable, args, {cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
    const chunks = [];
    let length = 0;
    let truncated = false;
    let timedOut = false;
    let failure = '';
    const append = (chunk) => {
      const room = Math.max(0, 128 * 1024 - length);
      if (room) chunks.push(chunk.subarray(0, room));
      length += Math.min(room, chunk.length);
      truncated ||= chunk.length > room;
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.once('error', (error) => { failure = error.message; });
    let drainTimer;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      // Drain queued output first. Descendants can keep inherited pipes open.
      drainTimer = setTimeout(() => {
        truncated = true;
        child.stdout.destroy();
        child.stderr.destroy();
      }, 500);
    }, timeout);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(drainTimer);
      resolveResult({
        at, elapsed: Date.now() - at, code, signal, timedOut, truncated, failure,
        output: Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

