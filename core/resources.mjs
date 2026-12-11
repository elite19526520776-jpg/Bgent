import { execFile } from 'node:child_process';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const options = {windowsHide: true, encoding: 'utf8', timeout: 3000, maxBuffer: 8192};

export async function codexResources(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid >= 2 ** 31) throw Error('Enter a valid Codex process ID.');
  let name;
  let memory;
  if (process.platform === 'win32') {
    const system = process.env.SystemRoot;
    if (!system) throw Error('SystemRoot unavailable.');
    const exe = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = 'Get-Process -Id ' + pid + ' -ErrorAction Stop | Select-Object ProcessName,WorkingSet64 | ConvertTo-Json -Compress';
    const {stdout} = await run(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {...options, timeout: 12_000})
      .catch((error) => {
        if (error.killed) throw Error('Windows process lookup timed out.', {cause: error});
        throw error;
      });
    const result = JSON.parse(stdout);
    name = result.ProcessName;
    memory = result.WorkingSet64;
  } else {
    const {stdout} = await run('/bin/ps', ['-p', String(pid), '-o', 'rss=', '-o', 'comm='], options);
    const match = /^\s*(\d+)\s+([^\r\n]+)\s*$/.exec(stdout);
    memory = Number(match?.[1]) * 1024;
    name = match?.[2]?.trim();
  }
  if (typeof name !== 'string' || !/^codex(?:-cli)?(?:\.exe)?$/i.test(basename(name)) || !Number.isFinite(memory)) {
    throw Error('The selected process is not a recognized Codex process.');
  }
  return {pid, memory, at: Date.now()};
}

