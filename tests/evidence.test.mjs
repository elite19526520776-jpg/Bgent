import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {git} from '../core/git.mjs';
import {get, logEvent, openStore, put, savePolicy} from '../core/store.mjs';
import {checkWorkspace, makeCheckpoint, exportRecovery} from '../core/workspace.mjs';
import {ingestQuota, quotaForecast} from '../core/quota-trend.mjs';
import {buildEfficiencyReport, buildCheckpointBrief, taskEvidence} from '../core/report.mjs';

test('partial quota updates preserve other pools and reset new-window estimates', () => {
  const at = 3600000;
  const pool = {pool: 'Display', poolId: 'primary-a', kind: 'primary', used: 20, minutes: 300, reset: Math.floor(at / 1000) + 25000};
  const other = {pool: 'Display', poolId: 'primary-b', kind: 'primary', used: 30, minutes: 120, reset: pool.reset};
  let entries = ingestQuota([], [pool, other], at, true);
  for (let i = 1; i < 5; i++) entries = ingestQuota(entries, [{...pool, used: pool.used + 4 * i}], at + i * 600000, false);
  assert.equal(entries.length, 2);
  const predicted = quotaForecast(entries[0], 10, at + 4 * 600000);
  assert.equal(predicted.percentPerHour, 24);
  assert.equal(predicted.minutesToReserve, 135);
  assert.equal(quotaForecast(entries[1], 10, at + 4 * 600000), null);
  entries = ingestQuota(entries, [{...pool, reset: pool.reset + 100, used: 2}], at + 3600000, false);
  assert.equal(quotaForecast(entries[0], 10, at + 3600000), null);
  entries = ingestQuota(entries, [other], at + 4000000, true);
  assert.deepEqual(entries.map((row) => row.poolId), [other.poolId]);
});

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'bgent-evidence-'));
  const root = join(base, 'source');
  const target = join(base, 'destination');
  mkdirSync(root); mkdirSync(target);
  git(root, ['init']);
  writeFileSync(join(root, 'main.py'), 'def main():\n    return 42\n');
  git(root, ['add', '.']);
  git(root, ['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','fixture']);
  writeFileSync(join(root, 'main.py'), 'def main():\n    return 23\n');
  const db = openStore(join(base, 'guard.sqlite3'));
  savePolicy(db, {root});
  t.after(() => { db.close(); rmSync(base, {recursive: true, force: true}); });
  return {db, root, target};
}

test('recovery copies the saved dirty bytes to a fresh directory and leaves source unchanged', async (t) => {
  const {db, root, target} = fixture(t);
  await makeCheckpoint(db, {root, goal: 'Preserve dirty change', criteria: 'Manual verification', includeRecovery: true});
  writeFileSync(join(root, 'main.py'), 'def main():\n    return 99\n');
  const result = exportRecovery(db, target);
  assert.equal(readFileSync(join(result.directory, 'files', 'main.py'), 'utf8'), 'def main():\n    return 23\n');
  assert.equal(readFileSync(join(root, 'main.py'), 'utf8'), 'def main():\n    return 99\n');
  assert.equal(result.files, 1);
  assert.notEqual(exportRecovery(db, target).directory, result.directory);
});

test('efficiency evidence labels official tokens, unknown usage and local events independently', async (t) => {
  const {db, root} = fixture(t);
  await makeCheckpoint(db, {root, goal: 'sensitive goal fixture', criteria: 'manual criterion fixture'});
  logEvent(db, {source: 'hook', event: 'PostModelRequest', details: {usage: {total: 10, cached: 3}}});
  logEvent(db, {source: 'hook', event: 'PostModelRequest', details: {status: 'failed'}});
  logEvent(db, {source: 'hook', event: 'PreToolUse', code: 'blocked-repeat'});
  logEvent(db, {source: 'hook', event: 'PostToolUse', code: 'repeat-error'});
  db.prepare('INSERT INTO managed_usage(turn,at,tokens,details) VALUES(?,?,?,?)')
    .run('turn', Date.now(), 9, JSON.stringify({total: 9}));
  const report = buildEfficiencyReport(db, [{poolId: 'x', pool: 'Official', kind: 'primary', used: 91}]);
  assert.equal(report.usage.hook.total, 10);
  assert.equal(report.usage.hook.measured, 1);
  assert.equal(report.usage.hook.unreported, 1);
  assert.equal(report.usage.managed.total, 9);
  assert.equal(report.interventions['blocked-repeat'], 1);
  assert.equal(report.interventions['repeat-error'], undefined);
  assert.equal(report.signals['repeat-error'], 1);
  assert.equal(report.officialQuota[0].used, 91);
  assert.doesNotMatch(JSON.stringify(report), /sensitive goal fixture|manual criterion fixture/);
  assert.match(buildCheckpointBrief(db, 'sensitive goal fixture'), /manual criterion fixture/);
  assert.doesNotMatch(buildCheckpointBrief(db, 'sensitive goal fixture'), /sensitive goal fixture/);
});

test('readiness requires matching stable exit evidence and reports stale work accurately', async (t) => {
  const {db, root} = fixture(t);
  await makeCheckpoint(db, {root, goal: 'Adjust answer', criteria: 'Existing checks pass'});
  assert.equal(taskEvidence(db).status, 'checkpoint');
  writeFileSync(join(root, 'main.py'), 'def main():\n    return 24\n');
  const report = await checkWorkspace(db);
  assert.equal(taskEvidence(db).status, 'changed');
  put(db, 'verification', {stable: true, code: 0, timedOut: false, revision: report.revision});
  assert.equal(taskEvidence(db).status, 'ready-for-review');
  put(db, 'check', {...report, count: 301, unresolved: 1, findings: Array.from({length: 300}, () => ({code: 'debug-print'}))});
  assert.equal(taskEvidence(db).status, 'changed');
  writeFileSync(join(root, 'main.py'), 'def main():\n    return 25\n');
  await checkWorkspace(db);
  assert.equal(taskEvidence(db).status, 'changed');
  assert.equal(get(db, 'verification').code, 0);
});

