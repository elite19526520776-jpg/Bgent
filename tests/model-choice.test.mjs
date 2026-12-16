import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseModel, planModel, taskTier } from '../core/model-choice.mjs';
import { ManagedCodex } from '../core/app-server.mjs';
import { openStore, put, savePolicy, get } from '../core/store.mjs';
import { processHook } from '../core/policy.mjs';

const models = ['gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6-luna'].map(id => ({id}));

test('select the least expensive suitable visible model, independent of catalog order', () => {
  for (const [text, model] of [
    ['帮我修复这个错别字', 'gpt-6-luna'], ['Translate hello', 'gpt-6-luna'],
    ['Draft an email', 'gpt-6.1-terra'], ['实现 CSV 导出并补测试', 'gpt-6.2-sol'],
    ['Debug an intermittent deadlock', 'gpt-6.3-astra'], ['排查线上故障并写回滚脚本', 'gpt-6.3-astra'],
    ['Something vague', 'gpt-6.2-sol'],
  ]) assert.equal(planModel(text, models.toReversed()).id, model);
  assert.equal(chooseModel('coding', [{id: 'gpt-6-sol'}, {id: 'gpt-6.2-sol'}]).id, 'gpt-6.2-sol');
  assert.equal(chooseModel('simple', [{id: 'gpt-5.4-mini'}, {id: 'gpt-6-luna'}]).sampleUsd, 0.00039);
  assert.equal(chooseModel('complex', [{id: 'gpt-6-luna'}, {id: 'custom'}]), null);
  assert.equal(planModel('继续', models, 'gpt-6.3-astra').id, 'gpt-6.3-astra');
  assert.equal(planModel('继续', [], 'gpt-6.3-astra').reason, 'default');
  assert.equal(taskTier('Translate ' + 'A'.repeat(1000)), 'coding');
});

test('classify the requested action separately from terms in short definitions', () => {
  for (const prompt of ['什么是死锁？', '解释一下 API', 'What is authentication?', 'Translate production']) {
    assert.equal(taskTier(prompt), 'simple', prompt);
  }
  for (const prompt of ['解释一下死锁并修复', '排查并发写入', 'Refactor multiple files', 'What is authentication? Implement it']) {
    assert.equal(taskTier(prompt), 'complex', prompt);
  }
  assert.equal(taskTier('修改错别字并补测试'), 'coding');
  assert.equal(taskTier('Write an email'), 'writing');
});

test('comparison contains distinct eligible alternatives in ascending sample cost order', () => {
  const plan = planModel('Implement export', [...models, {id: 'custom'}, ...models]);
  assert.deepEqual(plan.alternatives.map(row => row.id), ['gpt-6.1-sol', 'gpt-6.3-astra']);
  assert.equal(plan.sampleUsd, plan.alternatives[0].sampleUsd);
  assert.ok(plan.sampleUsd < plan.alternatives[1].sampleUsd);
  assert.deepEqual(planModel('Debug a race condition', models).alternatives, []);
  assert.equal(planModel('继续', models, 'gpt-6.3-astra').alternatives, undefined);
});

test('external tasks only keep a local classification and reported model', t => {
  const db = openStore(':memory:');
  t.after(() => db.close());
  savePolicy(db, {hookId: 'id'});
  put(db, 'installation', {tasks: true});
  const event = {session_id: 'session', turn_id: 'turn', cwd: process.cwd()};
  assert.deepEqual(processHook(db, {...event, hook_event_name: 'UserPromptSubmit', prompt: 'Translate private-phrase'}, 'id'), {});
  processHook(db, {...event, hook_event_name: 'PostModelRequest', model: 'gpt-6.2-sol'}, 'id');
  const [task] = get(db, 'codex-tasks');
  assert.equal(task.tier, 'simple');
  assert.equal(task.lastModel, 'gpt-6.2-sol');
  assert.doesNotMatch(JSON.stringify([task, db.prepare('SELECT details FROM events').all()]), /private-phrase/);
});

test('route once on submission, preserve manual choices, enforce workspace and fallback', async t => {
  const db = openStore(':memory:');
  t.after(() => db.close());
  const root = process.cwd();
  savePolicy(db, {root});
  const agent = new ManagedCodex(db);
  agent.models = models;
  const calls = [];
  agent.rpc = {async call(method, params) {
    calls.push([method, params.model]);
    if (method === 'turn/start') return {turn: {id: 'turn'}};
    return {thread: {id: 'thread'}, model: params.model ?? 'configured'};
  }};
  const request = {text: 'translate private-phrase', autoModel: true};
  await assert.rejects(agent.run(request), /checkpoint/);
  put(db, 'checkpoint', {root});
  await assert.rejects(agent.run({...request, question: true}), /read-only/);
  await agent.run(request);
  agent.active = false;
  await agent.run({...request, resume: 'thread', model: 'gpt-6.2-sol'});
  agent.active = false;
  agent.models = [];
  await agent.run(request);
  assert.deepEqual(calls, [
    ['thread/start', 'gpt-6-luna'], ['turn/start', 'gpt-6-luna'],
    ['thread/resume', 'gpt-6.2-sol'], ['turn/start', 'gpt-6.2-sol'],
    ['thread/start', undefined], ['turn/start', undefined],
  ]);
  assert.doesNotMatch(JSON.stringify(get(db, 'managed-threads')), /private-phrase/);
});
