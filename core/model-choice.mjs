import { rates, receiptModel } from './pricing.mjs';

// Capability floors are Bgent policy, not benchmark scores. Unknown work
// defaults to regular coding. A short follow-up can depend on a large task.
const complex = /架构|分布式|跨(平台|模块|服务|仓库)|多(模块|服务|线程)|并发|竞态|死锁|内存泄漏|数据迁移|数据库迁移|无损|鉴权|权限|认证|加密|支付|生产环境|回滚|线上故障|根因|反复失败|全[站局]重构|重构整个|\b(architectur\w*|distributed|cross[- ](?:platform|service|module)|concurren\w*|race condition|deadlock|memory leak|migration|auth(?:entication|orization)?|cryptograph\w*|payments?|production|rollback|root cause|intermittent)\b/i;
const coding = /实现|开发|修复|调试|排查|报错|重构|优化|新增功能|测试|脚本|接入|接口|构建|编译|部署|\b(implement|develop|fix|debug|troubleshoot|refactor|optimi[sz]e|tests?|script|integrate|api|build|deploy|compile|bug)\b/i;
const focused = /翻译|错别字|拼写|格式化|大小写|提取|排序|一句话|什么是|是什么|是什么意思|等于几|等于多少|^(你好|谢谢|解释一下|解释下|计算)|\b(translate|typos?|spelling|format|capitalize|extract|sort|what is|hello|summari[sz]e)\b|^[\d\s+*/().=?？×÷-]+$/i;
const writing = /文案|润色|起草|总结|改写|文档|邮件|使用说明|\b(draft|rewrite|polish|documentation|readme|email)\b/i;
const definition = /^(?:请(?:问|帮我)?|帮我)?\s*(?:什么是|解释一下|解释下|翻译|用一句话解释|what (?:is|are)\b|define\b|translate\b)|(?:是什么|是什么意思)[?？。!！]*$/i;
const multiple = /然后|并且|同时|以及|再帮我|并(?:修|写|补|加|改|实|部|排|设)|[；;\n]|\b(?:then|also|and)\b/i;
const action = /修复|修好|解决|改造|实现|部署|排查|修改|设计|重构|编写|写.{0,12}(?:程序|函数|代码|算法)|\b(?:fix|implement|deploy|debug|refactor|design|write|create|resolve|troubleshoot)\b/i;

export function taskTier(text) {
  const prompt = text.trim();
  const single = prompt.length <= 160 && !multiple.test(prompt);
  if (single && definition.test(prompt) && !action.test(prompt)) return 'simple';
  const development = coding.test(prompt) || (action.test(prompt) &&
    !/^(?:请|帮我)?(?:编写|写|write\b|create\b).{0,24}(?:邮件|文案|文档|email\b|documentation\b|readme\b)/i.test(prompt));
  const broad = /(?:跨|多个|全部|所有|整个)(?:项目|代码库|仓库|文件|模块|服务)|\b(?:repo[- ]wide|entire (?:project|repository)|multiple (?:files|services|modules))\b/i;
  if (complex.test(prompt) || (broad.test(prompt) && development)) return 'complex';
  if (single && /错别字|拼写错误|\btypos?\b/i.test(prompt) && !/部署|重构|实现|\b(?:deploy|refactor|implement)\b/i.test(prompt)) return 'simple';
  if (development) return 'coding';
  if (prompt.length <= 600 && focused.test(prompt)) return 'simple';
  if (writing.test(prompt)) return 'writing';
  return 'coding';
}

// Equal prices prefer the first listed generation. Compare a common sample
// of 1k fresh input, 4k cached input and 500 output tokens across candidates.
const families = {
  simple: ['gpt-6-luna', 'gpt-5.4-mini'],
  writing: ['gpt-6.1-terra', 'gpt-5.4-mini'],
  coding: ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-5.4', 'gpt-5.3-codex', 'gpt-5.2'],
  complex: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-5.5'],
};

function rankModels(tier, models) {
  const levels = Object.keys(families);
  const eligible = new Set(levels.slice(levels.indexOf(tier)).flatMap(level => families[level]));
  const available = new Map();
  for (const {id} of models) {
    const name = receiptModel(id);
    if (!available.has(name) || id === name) available.set(name, id);
  }
  const choices = [];
  for (const name of eligible) {
    if (!available.has(name)) continue;
    const [input, cached, output] = rates[name];
    const sampleUsd = (input + 4 * cached + 0.5 * output) / 1000;
    choices.push({id: available.get(name), sampleUsd});
  }
  return choices.sort((a, b) => a.sampleUsd - b.sampleUsd);
}

export function chooseModel(tier, models = Object.keys(rates).map(id => ({id}))) {
  return rankModels(tier, models)[0] ?? null;
}

export function planModel(text, models, previousModel) {
  const tier = taskTier(text);
  const followUp = /^(?:继续|接着来|再试一次|下一步|继续执行|continue|go on|retry|try again|next)[.!。！\s]*$/i.test(text.trim());
  if (followUp && previousModel && models.some(m => m.id === previousModel)) {
    return {tier, id: previousModel, reason: 'continue'};
  }
  const [choice, ...alternatives] = rankModels(tier, models);
  return {tier, ...choice, alternatives, reason: choice ? 'price' : 'default'};
}

// Other providers expose model families, not a shared API price catalog.
export function clientModel(agent, text, ids) {
  const tier = taskTier(text);
  if (agent === 'claude-code') return tier === 'complex' ? 'opus' : tier === 'simple' ? 'haiku' : 'sonnet';
  const family = tier === 'complex' || tier === 'coding' ? /-pro\b/i : /-flash\b/i;
  return ids.find(id => /^gemini-/i.test(id) && family.test(id)) ?? '';
}
