import { digest, get, taskId } from './store.mjs';
import { defaultPricingModel, estimateApiCost, pricingDate, pricingModels, pricingSource } from './pricing.mjs';

const metrics = ['total', 'input', 'cached', 'output', 'reasoning'];
const blockingFindings = new Set(['scope', 'possible-secret', 'test-file-removed', 'test-disabled',
  'review-removed-test', 'review-assertion-change']);
export const countReviewFindings = (findings) => findings.filter((item) => blockingFindings.has(item.code)).length;

function summarizeUsage(rows) {
  const totals = Object.fromEntries(metrics.map((key) => [key, null]));
  let measured = 0;
  const fieldsObserved = Object.fromEntries(metrics.map((key) => [key, 0]));
  for (const row of rows) {
    if (Number.isSafeInteger(row?.total) && row.total >= 0) measured++;
    for (const key of metrics) {
      if (!Number.isSafeInteger(row?.[key]) || row[key] < 0) continue;
      totals[key] = (totals[key] ?? 0) + row[key];
      fieldsObserved[key]++;
    }
  }
  return {...totals, records: rows.length, measured, unreported: rows.length - measured, fieldsObserved};
}

function reportedUsage(receipts, fallback) {
  const rows = receipts.map(row => row.usage);
  const totals = summarizeUsage(rows);
  // Input already includes cached tokens. Subtract only within a single receipt.
  let uncached = null;
  let paired = 0;
  for (const row of rows) {
    if (Number.isSafeInteger(row?.input) && Number.isSafeInteger(row?.cached) &&
        row.cached >= 0 && row.input >= row.cached) {
      uncached = (uncached ?? 0) + row.input - row.cached;
      paired++;
    }
  }
  return {...totals, uncached, paired, apiCost: estimateApiCost(receipts, fallback)};
}

export const pricingModel = db => get(db, 'pricing-model', defaultPricingModel);

// Reuse the retained audit trail so existing installations also get the breakdown.
export function codexUsage(db, tasks, now = Date.now()) {
  const fallback = pricingModel(db);
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const today = [];
  const since = Math.min(start.getTime(), ...tasks.map(task => task.firstSeen ?? 0));
  const grouped = new Map(tasks.map(task => [task.id, []]));
  const managed = new Set(get(db, 'managed-threads', []).map(thread => digest(thread.id)));
  const ids = new Map();
  const ended = new Map();
  const receipts = db.prepare("SELECT at,session,turn,event,details FROM events WHERE source='hook' " +
    "AND event IN ('PostModelRequest','Stop','Interrupt') AND at BETWEEN ? AND ? ORDER BY id");
  for (const row of receipts.iterate(since, now)) {
    const details = JSON.parse(row.details);
    if (details.agent !== 'codex' || details.managed || managed.has(row.session)) continue;
    if (row.event === 'PostModelRequest' && row.at >= start.getTime()) today.push(details);
    if (!row.turn) continue;
    const key = row.session + ':' + row.turn;
    if (!ids.has(key)) ids.set(key, taskId(row.session, row.turn));
    const id = ids.get(key);
    if (!grouped.has(id)) continue;
    if (row.event === 'PostModelRequest') grouped.get(id).push(details);
    else if (!ended.has(id)) ended.set(id, {event: row.event, at: row.at});
  }
  return {
    pricing: {fallback, models: pricingModels, date: pricingDate},
    today: reportedUsage(today, fallback),
    turns: Object.fromEntries(tasks.map(task => [task.id, {
      usage: reportedUsage(grouped.get(task.id), fallback), end: ended.get(task.id) ?? null,
    }])),
  };
}

export function taskEvidence(db) {
  const progress = get(db, 'task-progress');
  const acceptance = get(db, 'acceptance');
  const check = get(db, 'check');
  const verification = get(db, 'verification');
  const matched = Boolean(check?.revision && verification && check.revision === verification.revision && verification.stable);
  const green = matched && verification.code === 0 && !verification.timedOut;
  const unresolved = check?.unresolved ?? Math.max(countReviewFindings(check?.findings ?? []),
    (check?.count ?? 0) > (check?.findings.length ?? 0) ? 1 : 0);
  let status = 'no-checkpoint';
  if (progress || check) {
    if (acceptance && acceptance.revision === check?.revision) status = 'accepted';
    else if (matched && !green) status = 'check-failed';
    else if (green && !check.partial && !unresolved) status = 'ready-for-review';
    else if (check?.changed.length) status = 'changed';
    else status = 'checkpoint';
  }
  return {status, changed: check?.changed.length ?? null, findings: check?.count ?? null,
    unresolved, partial: check?.partial ?? progress?.partial ?? null, matchedCheck: matched,
    checkExit: matched ? verification.code : null, lastScan: check?.at ?? null};
}

export function buildCheckpointBrief(db, prompt = '') {
  const checkpoint = get(db, 'checkpoint');
  if (!checkpoint) return '';
  const present = String(prompt).replace(/\s+/g, ' ').trim().toLowerCase();
  const lines = [];
  for (const [label, text] of [['Goal', checkpoint.goal], ['Acceptance criteria', checkpoint.criteria]]) {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean && !present.includes(clean.toLowerCase())) lines.push(label + ' — ' + clean.slice(0, 350));
  }
  const current = taskEvidence(db);
  if (current.lastScan) lines.push('Latest workspace scan — ' + current.changed + ' changed files; ' +
    current.findings + ' advisory findings; ' + (current.matchedCheck ? 'matching check exit ' + current.checkExit : 'check evidence unavailable'));
  return lines.join('\n').slice(0, 1000);
}

export function buildEfficiencyReport(db, windows = [], at = Date.now()) {
  db.exec('BEGIN');
  try { return reportFromSnapshot(db, windows, at); }
  finally { db.exec('ROLLBACK'); }
}

function reportFromSnapshot(db, windows, at) {
  const checkpointAt = get(db, 'task-progress')?.at ?? 0;
  const oldest = db.prepare('SELECT MIN(at) AS at FROM events').get().at;
  const groups = db.prepare('SELECT source,event,code,COUNT(*) AS count FROM events WHERE at>=? GROUP BY source,event,code')
    .all(checkpointAt);
  const interventions = {};
  const signals = {};
  for (const row of groups) {
    if (/^blocked-|^test-exception-used$/.test(row.code)) interventions[row.code] = (interventions[row.code] ?? 0) + row.count;
    if (/^repeat-|^review-test-integrity$|^patch-unverified$/.test(row.code)) signals[row.code] = (signals[row.code] ?? 0) + row.count;
  }
  const hook = db.prepare("SELECT details FROM events WHERE at>=? AND source='hook' AND event='PostModelRequest'")
    .all(checkpointAt).map(({details}) => JSON.parse(details));
  const fallback = pricingModel(db);
  const managed = db.prepare('SELECT details FROM managed_usage WHERE at>=?').all(checkpointAt)
    .map(({details}) => JSON.parse(details));
  const questions = db.prepare("SELECT details FROM events WHERE at>=? AND source='client' AND event='question'")
    .all(checkpointAt).map(({details}) => JSON.parse(details));
  const clients = {};
  for (const agent of ['claude-code', 'antigravity']) {
    const rows = questions.filter(row => row.agent === agent);
    const priced = rows.filter(row => Number.isFinite(row.usd) && row.usd >= 0);
    clients[agent] = {...summarizeUsage(rows), priced: priced.length,
      reportedUsd: priced.length ? priced.reduce((sum, row) => sum + row.usd, 0) : null};
  }
  const scan = get(db, 'check');
  const quality = {};
  for (const item of scan?.findings ?? []) quality[item.code] = (quality[item.code] ?? 0) + 1;
  return {
    schema: 1, at, checkpointAt: checkpointAt || null, eventCoverageStartAt: oldest,
    usage: {hook: summarizeUsage(hook.map(row => row.usage)), managed: summarizeUsage(managed), clients, distinctSourcesMayOverlap: true},
    apiCostEstimate: {source: pricingSource, date: pricingDate, tier: 'standard', fallback: fallback || null,
      hook: estimateApiCost(hook, fallback)},
    officialQuota: windows.map(({pool, poolId, kind, used, minutes, reset, observedAt}) =>
      ({pool, poolId, kind, used, minutes, reset, observedAt})),
    task: taskEvidence(db), quality, interventions, signals, eventCounts: groups,
    measuredSavings: {subscription: null, tokens: null},
  };
}

