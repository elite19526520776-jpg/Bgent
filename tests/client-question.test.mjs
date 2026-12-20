import test from 'node:test';
import assert from 'node:assert/strict';
import { readAnswer, runClient, clientPath } from '../core/client-question.mjs';
import { clientModel } from '../core/model-choice.mjs';
import { logEvent, openStore } from '../core/store.mjs';
import { buildEfficiencyReport } from '../core/report.mjs';

test('auto selection uses local difficulty and only available Antigravity families', () => {
  const ids = ['claude-other', 'gemini-example-flash', 'gemini-example-pro'];
  for (const [prompt, alias, id] of [['Translate hello', 'haiku', ids[1]], ['修复编译错误', 'sonnet', ids[2]],
    ['排查并发死锁', 'opus', ids[2]]]) {
    assert.equal(clientModel('claude-code', prompt, []), alias);
    assert.equal(clientModel('antigravity', prompt, ids), id);
  }
  assert.equal(clientModel('antigravity', '修复编译错误', ids.slice(0,2)), '');
  assert.throws(() => clientPath('unknown'));
  assert.throws(() => runClient('', 'antigravity', '--invalid', 'hello'));
  assert.throws(() => runClient('', 'claude-code', '', ' '));
});

test('Claude separates cached reads and writes and preserves missing usage', () => {
  const raw = {result: 'hello', subtype: 'success', usage: {input_tokens: 8, cache_read_input_tokens: 7,
    cache_creation_input_tokens: 3, output_tokens: 4}, total_cost_usd: 0.012, modelUsage: {'claude-test': {}}};
  const read = () => readAnswer('claude-code', JSON.stringify(raw));
  assert.deepEqual(read(), {answer: 'hello', total: 22, cached: 7, output: 4, usd: 0.012, models: ['claude-test']});
  delete raw.usage.cache_creation_input_tokens;
  assert.equal(read().total, null);
  raw.is_error = true;
  assert.throws(read);
});

test('Antigravity only takes the final result and never adds step usage or cache twice', () => {
  const result = {status: 'SUCCESS', response: 'hello', usage: {total_tokens: 42, cache_read_tokens: 15, output_tokens: 3}};
  const read = () => readAnswer('antigravity', [
    {event: 'init'}, {event: 'step_update', step_update: {usage: result.usage}}, {event: 'result', result},
  ].map(row => JSON.stringify(row)).join('\r\n'));
  assert.deepEqual(read(), {answer: 'hello', total: 42, cached: 15, output: 3, usd: null, models: []});
  result.usage = {};
  assert.equal(read().total, null);
  result.status = 'ERROR';
  assert.throws(read);
  assert.throws(() => readAnswer('antigravity', '{"event":"init"}'));
});

test('export keeps direct client receipts separate from Codex usage and prices', t => {
  const db = openStore(':memory:');
  t.after(() => db.close());
  for (const details of [{agent: 'claude-code', total: 30, usd: 0.01}, {agent: 'claude-code', total: null},
    {agent: 'antigravity', total: 76, usd: null}]) logEvent(db, {source: 'client', event: 'question', details});
  const {usage, apiCostEstimate} = buildEfficiencyReport(db);
  assert.equal(usage.clients['claude-code'].unreported, 1);
  assert.equal(usage.clients['claude-code'].reportedUsd, 0.01);
  assert.equal(usage.clients.antigravity.total, 76);
  assert.equal(usage.clients.antigravity.reportedUsd, null);
  assert.equal(usage.hook.records, 0);
  assert.equal(apiCostEstimate.hook.usd, null);
});
