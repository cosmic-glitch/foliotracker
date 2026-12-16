// "From 52W high": how far a portfolio sits below its 52-week high with
// deposits and withdrawals taken out (owner's call, Dec 2026 — the raw-balance
// version let a deposit set a "high"). Same conventions as the 30D view:
//   - % is a Time-Weighted Return drawdown: daily step returns (Modified
//     Dietz, flows from thirty-day.ts computeStepFlowBetweenDays) chain into an
//     index; the high is the index's best day, and today's step is the
//     snapshot's trade-aware day-change %.
//   - $ is market P&L since that high (balance change minus net cash flows).
// Portfolios with under a year of Portfolio History use what they have (no
// backfill); `since` names the first day so the UI can say "since Mar 3".
//
// The year of steps is computed once per trading date on the VM
// (ensureHigh52wCache in high-52w-cache.ts, run by refresh-snapshots.ts) and cached in Redis; readers only
// fold in today's move. fromHigh52w is mirrored by src/utils/high52w.ts
// (separate build target — keep in sync; `npx playwright test high52w`).

import { shiftDateKey, createETDate } from './cache.js';
import { computeStepFlowBetweenDays, rowBoundaryMs } from './thirty-day.js';
import type { DbHoldingsHistory, DbPortfolioDailyValue } from './db.js';

// 52 weeks back from the active trading date.
export const HIGH_52W_LOOKBACK_DAYS = 364;

export interface High52wPoint {
  date: string;
  // Balance restated in last-close dollars: the recorded close plus every net
  // cash flow that came after it, so deposits never show as steps.
  value: number;
}

// Everything up to the last completed close before the active trading date.
export interface High52wState {
  peakDate: string; // best day of the TWR index
  peakIndex: number; // TWR index on peakDate (index starts at 1 on `since`)
  peakValue: number; // restated balance on peakDate (High52wPoint.value)
  lastDate: string;
  lastIndex: number;
  lastValue: number; // raw recorded balance on lastDate (= its restated value)
  since: string; // first recorded day in the window
}

export interface High52wSeries extends High52wState {
  points: High52wPoint[];
}

// `rows` is one portfolio's daily values; `edits` its holdings_history rows
// from a few days before the window; `historicalPrices` split-adjusted closes
// (split detection only — values come from the rows themselves).
export function computeHigh52wSeries(
  rows: DbPortfolioDailyValue[],
  edits: DbHoldingsHistory[],
  historicalPrices: Map<string, Map<string, number>>,
  tradingDate: string,
): High52wSeries | null {
  const cutoff = shiftDateKey(tradingDate, -HIGH_52W_LOOKBACK_DAYS);
  const byDate = new Map<string, DbPortfolioDailyValue>();
  for (const r of rows) {
    if (r.date >= cutoff && r.date < tradingDate && Number.isFinite(r.total_value)) byDate.set(r.date, r);
  }
  const days = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (days.length === 0) return null;

  const index: number[] = [1];
  const flowAfter: number[] = [0]; // net flow on each step (into day i)
  const pendingSplitShares = new Map<string, number>();
  for (let i = 1; i < days.length; i++) {
    const prev = days[i - 1];
    const curr = days[i];
    const startMs = rowBoundaryMs(prev);
    const endMs = rowBoundaryMs(curr);
    const stepEdits = edits.filter((e) => {
      const t = Date.parse(e.recorded_at);
      return t > startMs && t <= endMs;
    });
    const { netFlow, flowWeighted } = computeStepFlowBetweenDays(prev, curr, stepEdits, historicalPrices, pendingSplitShares);
    const denom = prev.total_value + flowWeighted;
    const step = denom > 0 ? (curr.total_value - prev.total_value - netFlow) / denom : 0;
    index.push(index[i - 1] * (Number.isFinite(step) ? Math.max(1 + step, 1e-4) : 1));
    flowAfter.push(Number.isFinite(netFlow) ? netFlow : 0);
  }

  // Restate each close with the flows that came later.
  const points: High52wPoint[] = new Array(days.length);
  let laterFlows = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    points[i] = { date: days[i].date, value: days[i].total_value + laterFlows };
    laterFlows += flowAfter[i];
  }

  let peak = 0;
  for (let i = 1; i < days.length; i++) if (index[i] > index[peak]) peak = i;
  const last = days.length - 1;
  return {
    peakDate: days[peak].date,
    peakIndex: index[peak],
    peakValue: points[peak].value,
    lastDate: days[last].date,
    lastIndex: index[last],
    lastValue: days[last].total_value,
    since: days[0].date,
    points,
  };
}

// Edits from a few days before the cutoff, so evening edits on the window's
// first recorded day are included (mirrors the 30D window).
export function high52wEditsSinceIso(tradingDate: string): string {
  return createETDate(shiftDateKey(tradingDate, -HIGH_52W_LOOKBACK_DAYS - 5), 0, 0).toISOString();
}

export interface FromHigh52w {
  change: number | null; // market P&L since the high (≤ 0), flows excluded
  changePercent: number | null; // TWR drawdown from the high (≤ 0)
  highDate: string | null; // null when today is the high
  since: string | null;
}

export const EMPTY_FROM_HIGH_52W: FromHigh52w = {
  change: null,
  changePercent: null,
  highDate: null,
  since: null,
};

// Fold today's trade-aware day change (snapshot day_change / %, or the
// regular-session pair) into the cached state. A fresh high reads 0%.
export function fromHigh52w(
  state: High52wState | null | undefined,
  dayChange: number,
  dayChangePercent: number,
): FromHigh52w {
  if (!state || !Number.isFinite(dayChange) || !Number.isFinite(dayChangePercent)) return EMPTY_FROM_HIGH_52W;
  const indexNow = state.lastIndex * Math.max(1 + dayChangePercent / 100, 1e-4);
  if (!(state.peakIndex > 0) || indexNow >= state.peakIndex) {
    return { change: 0, changePercent: 0, highDate: null, since: state.since };
  }
  return {
    change: Math.min(state.lastValue + dayChange - state.peakValue, 0),
    changePercent: (indexNow / state.peakIndex - 1) * 100,
    highDate: state.peakDate,
    since: state.since,
  };
}
