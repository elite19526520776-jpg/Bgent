import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { openStore, savePolicy, snapshot } from '../core/store.mjs';
import { processHook } from '../core/policy.mjs';

const root = mkdtempSync(join(tmpdir(), 'bgent-benchmark-'));
const db = openStore(join(root, 'bench.sqlite3'));
const turns = 40;
const readsPerRevision = 6;

function run(mode) {
  savePolicy(db, {root, mode, authorizeRepeat: mode === 'balanced', repeat: 3});
  const at = performance.now();
  const latency = [];
  let reads = 0;
  let denials = 0;
  let wrongfulDenials = 0;
  let usefulReads = 0;
  let knownRedundantReads = 0;
  for (let turn = 0; turn < turns; turn++) for (let revision = 0; revision < 2; revision++) {
    const file = join(root, 'file.txt');
    const expected = 'fixture ' + turn + '.' + revision;
    writeFileSync(file, expected);
    for (let attempt = 0; attempt < readsPerRevision; attempt++) {
      const event = {cwd: root, session_id: mode, turn_id: 'turn-' + turn,
        tool_name: 'Bash', tool_use_id: [turn, revision, attempt].join('-'), tool_input: {command: 'cat file.txt'}};
      const start = performance.now();
      const decision = processHook(db, {...event, hook_event_name: 'PreToolUse'});
      latency.push(performance.now() - start);
      if (decision.hookSpecificOutput?.permissionDecision === 'deny') {
        denials++;
        if (attempt === 0) wrongfulDenials++;
      } else {
        const actual = readFileSync(file, 'utf8');
        assert.equal(actual, expected);
        reads++;
        if (attempt === 0) usefulReads++; else knownRedundantReads++;
        processHook(db, {...event, hook_event_name: 'PostToolUse', tool_response: {exit_code: 0, output: actual}});
      }
    }
  }
  latency.sort((a, b) => a - b);
  return {mode, candidates: turns * 2 * readsPerRevision, localReadsExecuted: reads, denials, wrongfulDenials,
    usefulReads, knownRedundantReads, fixtureCompleted: usefulReads === turns * 2,
    elapsedMs: Math.round(performance.now() - at), corePreToolP95Ms: +latency[Math.floor(latency.length * 0.95)].toFixed(3)};
}

try {
  const [control, treatment] = [run('observe'), run('balanced')];
  const auditDenials = snapshot(db).totals.filter((row) => row.code === 'blocked-repeat').reduce((sum, row) => sum + row.count, 0);
  assert.equal(auditDenials, treatment.denials);
  assert.equal(treatment.wrongfulDenials, 0);
  assert.ok(treatment.fixtureCompleted);
  assert.ok(treatment.knownRedundantReads < control.knownRedundantReads);
  console.log(JSON.stringify({method: 'paired deterministic local replay with actual file IO', control, treatment, auditDenials,
    knownRedundantReadReduction: (control.knownRedundantReads - treatment.knownRedundantReads) / control.knownRedundantReads,
    modelRequests: 0, measuredCloudTokenSavings: null, measuredSubscriptionSavings: null}, null, 2));
} finally {
  db.close();
  rmSync(root, {recursive: true, force: true});
}

