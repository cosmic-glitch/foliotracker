// "From 52W high": how far a portfolio's raw total value sits below its highest
// daily close of the past 52 weeks. Deliberately NOT flow-adjusted (product
// call, Dec 2026): a deposit can set a new high and a withdrawal reads as a
// drawdown — it answers "what was my balance at its peak?", not "how did my
// investments do?" (that's the 30D TWR view). Portfolios with under a year of
// Portfolio History simply use what they have (no backfill); `since` carries
// the first day so the UI can say "since Mar 3" instead of "52-week high".
//
// Client mirror of api/_lib/high-52w.ts (separate build target — keep in sync).

// 52 weeks back from the active trading date.
export const HIGH_52W_LOOKBACK_DAYS = 364;

export interface High52w {
  value: number; // highest recorded daily close in the window
  date: string; // 'YYYY-MM-DD' of that close
  since: string; // first recorded day in the window
}

export function computeHigh52w(rows: { date: string; total_value: number }[]): High52w | null {
  let best: { value: number; date: string } | null = null;
  let since: string | null = null;
  for (const r of rows) {
    if (!Number.isFinite(r.total_value)) continue;
    if (since === null || r.date < since) since = r.date;
    if (best === null || r.total_value > best.value) best = { value: r.total_value, date: r.date };
  }
  return best && since ? { ...best, since } : null;
}

export interface FromHigh52w {
  change: number | null; // currentValue − high (≤ 0)
  changePercent: number | null; // % below the high (≤ 0)
  highValue: number | null;
  highDate: string | null; // null when today's live value is the high
  since: string | null;
}

export const EMPTY_FROM_HIGH_52W: FromHigh52w = {
  change: null,
  changePercent: null,
  highValue: null,
  highDate: null,
  since: null,
};

// Today's live value counts as a candidate high, so a portfolio at a fresh
// peak reads 0% rather than above 100% of its old high.
export function fromHigh52w(high: High52w | null | undefined, currentValue: number): FromHigh52w {
  if (!high || !Number.isFinite(currentValue) || high.value <= 0) return EMPTY_FROM_HIGH_52W;
  if (currentValue >= high.value) {
    return { change: 0, changePercent: 0, highValue: currentValue, highDate: null, since: high.since };
  }
  return {
    change: currentValue - high.value,
    changePercent: (currentValue / high.value - 1) * 100,
    highValue: high.value,
    highDate: high.date,
    since: high.since,
  };
}
