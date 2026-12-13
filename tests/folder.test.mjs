import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { git, physicalPath } from '../core/git.mjs';
import { get, openStore, savePolicy, snapshot } from '../core/store.mjs';
import { workspaceFingerprint } from '../core/tool-evidence.mjs';
import { checkWorkspace, makeCheckpoint, revision } from '../core/workspace.mjs';

function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'bgent-folder-'));
  const root = join(parent, '我的项目 folder');
  mkdirSync(root);
  const db = openStore(join(parent, 'guard.sqlite3'));
  t.after(() => { db.close(); rmSync(parent, {recursive: true, force: true}); });
  const start = (folder = root) => makeCheckpoint(db, {root: folder, goal: 'Track', criteria: 'Review'}, {select: true});
  return {root, parent, db, start};
}

test('quick start leaves an empty folder untouched and tracks changes without Git', async (t) => {
  const {root, db, start} = fixture(t);
  await start();
  const first = snapshot(db);
  assert.deepEqual(readdirSync(root), []);
  assert.equal(first.checkpoint.kind, 'folder');
  assert.equal(first.checkpoint.count, 0);
  assert.equal(first.watch, true);
  assert.equal(first.recovery, null);
  assert.equal(first.acceptance, null);
  assert.equal(first.policy.mode, 'observe');
  mkdirSync(join(root, 'src'));
  const testFile = join(root, 'src', 'new.test.ts');
  writeFileSync(testFile, 'test.skip("check", () => {});');
  assert.equal(await start(), false);
  const report = await checkWorkspace(db);
  assert.deepEqual(report.changed, ['src/new.test.ts']);
  assert.ok(report.findings.some(item => item.code === 'test-disabled'));
  assert.equal(report.revision, revision(root).key);
  assert.equal(report.partial, false);
  const persisted = snapshot(db).check;
  const poll = await checkWorkspace(db, {background: true});
  assert.deepEqual(poll.findings, persisted.findings);
  savePolicy(db, {forbidden: ['src']});
  const rescoped = await checkWorkspace(db, {background: true});
  assert.ok(rescoped.findings.some(item => item.code === 'scope'));
  await makeCheckpoint(db, {root, goal: 'Task', criteria: 'Review', includeRecovery: true});
  writeFileSync(testFile, 'test("check", () => {});');
  assert.deepEqual((await checkWorkspace(db)).changed, ['src/new.test.ts']);
  rmSync(testFile);
  assert.ok((await checkWorkspace(db)).findings.some(item => item.code === 'test-file-removed'));
  assert.equal(existsSync(join(root, '.git')), false);
});

test('selected subfolder stays local and excludes links, build output and credentials', async (t) => {
  const {root, parent, db, start} = fixture(t);
  git(parent, ['init']);
  const outside = join(parent, 'other');
  mkdirSync(outside);
  writeFileSync(join(outside, 'outside.txt'), 'outside');
  symlinkSync(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const name of ['node_modules', 'dist', '.codex']) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'ignore.js'), '1');
  }
  for (const name of ['.env', 'id_rsa', 'id.pem', 'keep.txt']) writeFileSync(join(root, name), name);
  await start();
  assert.equal(snapshot(db).policy.root, physicalPath(root));
  assert.deepEqual(Object.keys(get(db, 'checkpoint').files), ['keep.txt']);
  assert.throws(() => workspaceFingerprint(root), /Git root/);
  mkdirSync(join(root, '.git'));
  assert.throws(() => workspaceFingerprint(root), /Git root/);
  git(root, ['init']);
  await assert.rejects(checkWorkspace(db), /tracking changed/);
});

test('failed selection preserves the previous baseline, switching resets approvals', async (t) => {
  const {root, parent, db, start} = fixture(t);
  await start();
  savePolicy(db, {authorizeScope: true, allowed: ['src']});
  const before = snapshot(db);
  const bad = join(parent, 'bad');
  writeFileSync(bad, 'not a directory');
  await assert.rejects(start(bad));
  assert.deepEqual(snapshot(db).checkpoint, before.checkpoint);
  assert.deepEqual(snapshot(db).policy, before.policy);
  const other = join(parent, 'other');
  mkdirSync(other);
  git(other, ['init']);
  await start(other);
  const next = snapshot(db);
  assert.equal(next.checkpoint.kind, 'git');
  assert.equal(next.policy.authorizeScope, false);
  assert.deepEqual(next.policy.allowed, []);
});
