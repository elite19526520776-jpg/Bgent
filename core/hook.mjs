import { existsSync } from 'node:fs';
import { openStore, readPolicy } from './store.mjs';
import { processHook } from './policy.mjs';
import { setGitBinary } from './git.mjs';
import { identityField } from './agents.mjs';

async function main() {
  const [file, identity, gitExecutable, agent = 'codex'] = process.argv.slice(2);
  setGitBinary(gitExecutable);
  if (!file || !identity || !existsSync(file)) return {};
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 1024 * 1024) return {};
    chunks.push(chunk);
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
  const db = openStore(file, {existing: true});
  try {
    if (readPolicy(db)[identityField(agent)] !== identity) return {};
    return processHook(db, payload, identity, agent);
  } finally {
    db.close();
  }
}

let result = {};
try { result = await main(); } catch {}
process.stdout.write(JSON.stringify(result) + '\n');

