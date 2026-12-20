import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { locate } from './git.mjs';

export function clientPath(agent) {
  if (!['claude-code', 'antigravity'].includes(agent)) throw Error('Unknown agent.');
  const claude = agent === 'claude-code';
  const name = claude ? 'claude' : 'agy';
  const found = locate(name);
  if (found) return found;
  const binary = process.platform === 'win32' ? name + '.exe' : name;
  const paths = [join(homedir(), '.local', 'bin', binary)];
  if (process.platform === 'win32') {
    if (claude && process.env.APPDATA) paths.push(join(process.env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', binary));
    if (!claude && process.env.LOCALAPPDATA) paths.push(join(process.env.LOCALAPPDATA, 'agy', 'bin', binary));
  } else paths.push(join('/usr/local/bin', binary), join('/opt/homebrew/bin', binary));
  return paths.find(path => statSync(path, {throwIfNoEntry: false})?.isFile()) ?? null;
}

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
export async function gravityModels(executable) {
  const {stdout} = await promisify(execFile)(executable, ['models'], {
    timeout: 10000, maxBuffer: 256000, windowsHide: true, env: {...process.env, NO_COLOR: '1'},
  });
  return [...new Set(stdout.match(/\b(?:gemini|claude|gpt)-[a-z0-9][a-z0-9.-]{1,80}\b/gi) ?? [])];
}

export function readAnswer(agent, stdout) {
  const claude = agent === 'claude-code';
  const data = claude ? JSON.parse(stdout) : stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
    .findLast(item => item.event === 'result')?.result;
  const answer = claude ? data?.result : data?.response;
  if (!data || (claude ? data.is_error || data.subtype !== 'success' : data.status !== 'SUCCESS') ||
      typeof answer !== 'string' || !answer.trim()) throw Error('No successful response.');
  const usage = data.usage ?? {};
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  const cached = count(claude ? usage.cache_read_input_tokens : usage.cache_read_tokens);
  const writes = count(usage.cache_creation_input_tokens);
  // Claude separates fresh input, cache writes and reads. Antigravity
  // supplies a total that already includes cache reads and thinking.
  const total = claude ? ([input, output, cached, writes].includes(null) ? null : count(input + output + cached + writes)) :
    count(usage.total_tokens);
  const usd = claude && Number.isFinite(data.total_cost_usd) && data.total_cost_usd >= 0 ? data.total_cost_usd : null;
  return {answer, total, output, cached, usd, models: claude ? Object.keys(data.modelUsage ?? {}).slice(0, 10) : []};
}

export function runClient(executable, agent, model, text, signal, env = process.env) {
  if (typeof text !== 'string' || !text.trim() || text.length > 24000) throw Error('Enter up to 24,000 characters.');
  if (!['claude-code', 'antigravity'].includes(agent) || typeof model !== 'string' ||
      (model && !/^[a-z0-9][a-z0-9._-]{0,99}$/i.test(model))) throw Error('Invalid model or agent.');
  const claude = agent === 'claude-code';
  const args = claude ? ['--print', '--output-format', 'json', '--no-session-persistence',
    '--tools', '', '--disable-slash-commands', '--strict-mcp-config'] :
    ['--mode', 'plan', '--disable-slash-commands', '--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (model) args.push('--model', model);
  const cwd = mkdtempSync(join(tmpdir(), 'bgent-ask-'));
  return new Promise((resolve, reject) => {
    const child = execFile(executable, args, {cwd, env, signal, windowsHide: true, timeout: 180_000, maxBuffer: 4_000_000},
      (error, stdout) => {
        if (error) return reject(Error(signal.aborted ? 'cancelled' : error.killed ? 'timeout' : 'client'));
        try { resolve(readAnswer(agent, stdout)); } catch { reject(Error('response')); }
      });
    child.stdin.on('error', () => { /* The exit callback handles a closed pipe. */ });
    child.stdin.end(claude ? text : JSON.stringify({event: 'user', message: {content: text}}) + '\n');
  }).finally(() => {
    try { rmdirSync(cwd); } catch { /* Never recursively delete client-created files. */ }
  });
}
