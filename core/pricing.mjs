// OpenAI Standard text rates in USD per million tokens, in the order
// uncached input, cached input, output. See /api/docs/models/<model> for tiers.
export const pricingDate = '2026-12-13';
export const pricingSource = 'https://developers.openai.com/api/docs/pricing';
export const defaultPricingModel = 'gpt-6.3-astra';
export const rates = {
  'gpt-6.3-astra': [8, 0.4, 40],
  'gpt-6.2-astra': [8, 0.4, 40],
  'gpt-6.2-sol': [2, 0.1, 10],
  'gpt-6.1-sol': [2, 0.1, 10],
  'gpt-6.1-terra': [1, 0.05, 5],
  'gpt-6-astra': [10, 1, 50],
  'gpt-6-sol': [2, 0.2, 10],
  'gpt-6-luna': [0.1, 0.01, 0.5],
  'gpt-5.6-sol': [5, 0.5, 30],
  'gpt-5.5': [5, 0.5, 30],
  'gpt-5.4': [2.5, 0.25, 15],
  'gpt-5.4-mini': [0.75, 0.075, 4.5],
  'gpt-5.3-codex': [1.75, 0.175, 14],
  'gpt-5.2': [1.75, 0.175, 14],
};
const flat = new Set(['gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.2']);
export const pricingModels = Object.keys(rates);

// Only persist known public model IDs. Never substitute the fallback for an
// explicitly reported custom model, even if it resembles a supported name.
export function receiptModel(value) {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 96) return 'unsupported';
  const model = value.toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, '');
  return pricingModels.includes(model) ? model : 'unsupported';
}

export function estimateApiCost(receipts, fallback) {
  let uncached = 0, cached = 0, output = 0;
  let priced = 0, assumed = 0, unsupported = 0, incomplete = 0, noModel = 0;
  const groups = new Map();
  for (const {model, usage} of receipts) {
    const id = model ?? fallback;
    if (!id) { noModel++; continue; }
    if (!pricingModels.includes(id)) { unsupported++; continue; }
    const {input, cached: hits, output: generated, total} = usage ?? {};
    if (![input, hits, generated].every(n => Number.isSafeInteger(n) && n >= 0) ||
        hits > input || (total != null && total !== input + generated)) {
      incomplete++;
      continue;
    }
    const long = !flat.has(id) && input > 272_000;
    const [i, c, o] = rates[id];
    const inputRate = long ? i * 2 : i;
    const cacheRate = long ? c * 2 : c;
    const outputRate = long ? o * 1.5 : o;
    // Integer nanodollars keep sub-cent requests exact until the final sum.
    const a = (input - hits) * Math.round(inputRate * 1000);
    const b = hits * Math.round(cacheRate * 1000);
    const d = generated * Math.round(outputRate * 1000);
    if (!Number.isSafeInteger(uncached + cached + output + a + b + d)) { incomplete++; continue; }
    uncached += a;
    cached += b;
    output += d;
    priced++;
    if (model == null) assumed++;
    const key = id + '/' + long;
    const group = groups.get(key) ?? {model: id, long, inputRate, cacheRate, outputRate, requests: 0, nano: 0};
    group.requests++;
    group.nano += a + b + d;
    groups.set(key, group);
  }
  const usd = nano => priced ? nano / 1e9 : null;
  return {usd: usd(uncached + cached + output), uncachedUsd: usd(uncached), cachedUsd: usd(cached),
    outputUsd: usd(output), priced, assumed, unsupported, incomplete, noModel,
    groups: Array.from(groups.values(), ({nano, ...group}) => ({...group, usd: usd(nano)}))};
}
