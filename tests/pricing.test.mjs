import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateApiCost, receiptModel } from '../core/pricing.mjs';

const astra = 'gpt-6.3-astra';
const request = (input, cached, output, model) => ({model, usage: {input, cached, output, total: input + output}});

test('price mixed models per receipt, counting cached and reasoning tokens once', () => {
  const first = request(200_000, 150_000, 10_000, astra);
  first.usage.reasoning = 9000;
  const cost = estimateApiCost([first, request(200_000, 100_000, 1000, 'gpt-6.2-sol')], 'gpt-5.4');
  assert.deepEqual([cost.uncachedUsd, cost.cachedUsd, cost.outputUsd, cost.usd], [0.6, 0.07, 0.41, 1.08]);
  assert.equal(cost.assumed, 0);
  assert.deepEqual(cost.groups.map(g => [g.long, g.usd]), [[false, 0.86], [false, 0.22]]);
});

test('only a single input above 272K switches the full request to long rates', () => {
  const cost = estimateApiCost([request(272000, 272000, 1000), request(272001, 272000, 1000)], astra);
  assert.equal(cost.assumed, 2);
  assert.deepEqual(cost.groups.map(g => [g.long, g.usd]), [[false, 0.1488], [true, 0.277616]]);
  assert.equal(cost.usd, 0.426416);
  assert.equal(estimateApiCost([request(300000, 0, 0, 'gpt-5.4-mini')]).usd, 0.225);
});

test('invalid, unsupported or absent data never silently becomes a zero price', () => {
  const cost = estimateApiCost([{}, request(1, 2, 0), request(1, null, 0), request(0, 0, -1),
    request(Number.MAX_SAFE_INTEGER, 0, 0), request(1, 0, 1, 'unsupported'),
    {usage: {input: 2, cached: 0, output: 1, total: 20}}], astra);
  assert.deepEqual([cost.usd, cost.priced, cost.incomplete, cost.unsupported], [null, 0, 6, 1]);
  assert.equal(estimateApiCost([request(0, 0, 0)], astra).usd, 0);
  assert.equal(estimateApiCost([request(1, 1, 0)], '').noModel, 1);
  assert.equal(estimateApiCost([request(1, 1, 0)], 'gpt-5.3-codex').usd, 0.000000175);
  assert.equal(receiptModel('gpt-5.4-2026-03-05'), 'gpt-5.4');
  assert.equal(receiptModel('gpt-5.4-custom'), 'unsupported');
  assert.equal(receiptModel('constructor'), 'unsupported');
});
