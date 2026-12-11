// The time-weighted EWMA reducer below is from agent-quota-guard (MIT).
// See THIRD_PARTY_NOTICES.md for the exact revision and license.
function updateEwma(prev, ratePctPerHour, spanStartTs, ts, halfLifeHours) {
  if (!prev) {
    return {
      rate_pct_per_hour: ratePctPerHour,
      updated_at: ts,
      valid_samples: 1,
      first_valid_ts: spanStartTs,
    };
  }
  const dtHours = (ts - prev.updated_at) / 3600;
  const alpha = 1 - Math.pow(0.5, dtHours / halfLifeHours);
  return {
    rate_pct_per_hour: prev.rate_pct_per_hour + alpha * (ratePctPerHour - prev.rate_pct_per_hour),
    updated_at: ts,
    valid_samples: prev.valid_samples + 1,
    first_valid_ts: prev.first_valid_ts,
  };
}

export function ingestQuota(current, windows, at, replace = false) {
  const key = (item) => JSON.stringify([item.poolId ?? item.pool, item.kind]);
  const previous = new Map(current.map((item) => [key(item), item]));
  const result = replace ? new Map() : new Map(previous);
  const now = at / 1000;
  for (const window of windows.slice(0, 50)) {
    const id = key(window);
    const last = previous.get(id);
    if (last?.observedAt > at) { result.set(id, last); continue; }
    const sameWindow = last && window.reset === last.reset && window.reset > now &&
      window.minutes === last.minutes && window.used >= last.used;
    let trend = sameWindow ? last.trend : null;
    const sample = last?.sample ?? (last && {used: last.used, at: last.observedAt});
    const interval = sample ? (at - sample.at) / 1000 : 0;
    if (sameWindow && interval >= 60) {
      const rate = (window.used - sample.used) * 3600 / interval;
      const halfLife = Math.min(24, Math.max(0.5, (window.minutes ?? 180) / 360));
      trend = updateEwma(trend, rate, sample.at / 1000, now, halfLife);
    } else if (sameWindow) {
      // Preserve the last accepted statistical sample across clustered updates.
      result.set(id, {...window, used: window.used, observedAt: at, trend, sample});
      continue;
    }
    result.set(id, {...window, observedAt: at, trend});
  }
  return [...result.values()].slice(-50);
}

export function quotaForecast(entry, reserve, now = Date.now()) {
  const {trend, reset, minutes} = entry;
  const span = Math.max(15, Math.min(120, (minutes ?? 300) / 10)) * 60;
  if (!trend || trend.valid_samples < 3 || trend.updated_at - trend.first_valid_ts < span ||
    trend.rate_pct_per_hour <= 0 || reset <= now / 1000 ||
    (now / 1000 - trend.updated_at > Math.max(span, 30 * 60))) return null;
  const remaining = Math.max(0, 100 - reserve - entry.used);
  const projected = remaining * 60 / trend.rate_pct_per_hour;
  return {
    percentPerHour: Math.round(trend.rate_pct_per_hour * 100) / 100,
    minutesToReserve: projected < (reset * 1000 - now) / 60_000 ? Math.ceil(projected) : null,
    observations: trend.valid_samples + 1,
  };
}

