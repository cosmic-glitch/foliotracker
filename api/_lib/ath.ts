// Landing page "From ATH" switch: how far each portfolio sits below its
// all-time high with deposits and withdrawals taken out (owner's call, Dec
// 2026), same conventions as the 30D view:
//   - % is a Time-Weighted Return drawdown: daily step returns (Modified
//     Dietz, flows from thirty-day.ts computeStepFlowBetweenDays) chain into an
//     index; the high is the index's best day, and today's step is the
//     snapshot's trade-aware day-change %.
//   - $ is market P&L since that high (balance change minus net cash flows).
// "All-time" is all of Portfolio History, which starts in Feb 2026 at the
// earliest (later for newer portfolios).
//
// The history of steps is built once per trading date on the VM
// (ensureAthCache in ath-cache.ts, run by refresh-snapshots.ts) and cached in
// Redis; api/portfolios.ts only folds in today's move.

import { createETDate } from './cache.js';
import { computeStepFlowBetweenDays, rowBoundaryMs } from './thirty-day.js';
import type { DbHoldingsHistory, DbPortfolioDailyValue } from './db.js';

// Everything up to the last completed close before the active trading date.
export interface AthState {
  peakDate: string; // best day of the TWR index
  peakIndex: number; // TWR index on peakDate (index starts at 1 on the first day)
  peakValue: number; // close on peakDate restated with every later net cash flow
  lastIndex: number;
  lastValue: number; // recorded close on the last day
}

// `rows` is one portfolio's daily values; `edits` its holdings_history rows;
// `historicalPrices` split-adjusted closes (split detection only — values come
// from the rows themselves). Rows on/after `tradingDate` are left to today's
// day change.
export function computeAthState(
  rows: DbPortfolioDailyValue[],
  edits: DbHoldingsHistory[],
  historicalPrices: Map<string, Map<string, number>>,
  tradingDate: string,
): AthState | null {
  const byDate = new Map<string, DbPortfolioDailyValue>();
  for (const r of rows) {
    if (r.date < tradingDate && Number.isFinite(r.total_value)) byDate.set(r.date, r);
  }
  const days = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (days.length === 0) return null;

  let index = 1;
  let peak = { date: days[0].date, index: 1, close: days[0].total_value };
  let flowsSincePeak = 0;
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
    const flow = Number.isFinite(netFlow) ? netFlow : 0;
    const denom = prev.total_value + flowWeighted;
    const step = denom > 0 ? (curr.total_value - prev.total_value - flow) / denom : 0;
    index *= Number.isFinite(step) ? Math.max(1 + step, 1e-4) : 1;
    flowsSincePeak += flow;
    if (index > peak.index) {
      peak = { date: curr.date, index, close: curr.total_value };
      flowsSincePeak = 0;
    }
  }
  return {
    peakDate: peak.date,
    peakIndex: peak.index,
    peakValue: peak.close + flowsSincePeak,
    lastIndex: index,
    lastValue: days[days.length - 1].total_value,
  };
}

// Edits that can touch a step between the first and last rows.
export function athEditsSinceIso(firstDate: string): string {
  return createETDate(firstDate, 0, 0).toISOString();
}

export interface FromAth {
  change: number | null; // market P&L since the high (≤ 0), flows excluded
  changePercent: number | null; // TWR drawdown from the high (≤ 0)
}

export const EMPTY_FROM_ATH: FromAth = { change: null, changePercent: null };

// Fold today's trade-aware day change (snapshot day_change / %, or the
// regular-session pair) into the cached state. A fresh high reads 0%.
export function fromAth(state: AthState | null | undefined, dayChange: number, dayChangePercent: number): FromAth {
  if (!state || !Number.isFinite(dayChange) || !Number.isFinite(dayChangePercent)) return EMPTY_FROM_ATH;
  const indexNow = state.lastIndex * Math.max(1 + dayChangePercent / 100, 1e-4);
  if (!(state.peakIndex > 0) || indexNow >= state.peakIndex) return { change: 0, changePercent: 0 };
  return {
    change: Math.min(state.lastValue + dayChange - state.peakValue, 0),
    changePercent: (indexNow / state.peakIndex - 1) * 100,
  };
}

// Pure cache-freshness decision for ensureAthCache (ath-cache.ts):
// - When `force` is true, always rebuild.
// - Once the prior day's post-close recording window is closed (`!isRecordingWindowOpen`,
//   e.g. from ET midnight through the next close, or Sunday 9 p.m. ET), rebuild
//   until the finalized marker is written — so a missed/failed 00:00 ET tick
//   retries cleanly on the next 5-minute tick.
// - While the evening recording window is open (e.g. 9 p.m.–11:59 p.m. ET on a
//   weekday, or 4:15 p.m.–8:59 p.m. ET), build once when the cache is cold.
export function shouldBuildAthCache(opts: {
  force: boolean;
  isRecordingWindowOpen: boolean;
  hasCachedStates: boolean;
  isFinalizedCached: boolean;
}): boolean {
  if (opts.force) return true;
  if (!opts.isRecordingWindowOpen) {
    return !opts.isFinalizedCached;
  }
  return !opts.hasCachedStates;
}
