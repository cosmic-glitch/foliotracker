// Actual-history, cash-flow-adjusted 30-day portfolio performance.
//
// Builds the 30D series from actual portfolio_daily_values rows (and today's
// live state) rather than back-projecting today's share counts onto historical
// prices:
//
//   1. Chart points carry the actual recorded dollar balances (matching
//      Portfolio History to the penny), plus `netFlow` on deposit/withdrawal
//      days so PerformanceChart can mark them and keep benchmark comparisons
//      honest.
//   2. Each completed day-to-day step diffs consecutive portfolio_daily_values
//      holdings snapshots against Yahoo's split-adjusted closes in
//      historicalPrices so stock splits (even when DB shares aren't updated
//      until a day or two later) never register as fake crashes or deposits.
//      holdings_history supplies price_override values and pre-session vs.
//      post-close timing.
//   3. Today's live point connects from the latest prior recorded close using
//      any pre-session/weekend diff plus today's day-flows.ts trades.
//   4. Step returns chain into Time-Weighted Return (TWR) for % performance,
//      while dollar P&L is V_now − V_0 − Σ flows (reconciling with per-holding
//      trade-aware 30D dollar gains accumulated on the same pass).

import {
  createETDate,
  getRegularCloseTime,
  shiftDateKey,
} from './cache.js';
import type {
  DailyValueHolding,
  DbHolding,
  DbHoldingsHistory,
  DbPortfolioDailyValue,
  HistoryDataPoint,
  SnapshotHolding,
} from './db.js';
import type {
  ClosedTodayLine,
  DayEdits,
  TradeWindow,
} from './day-flows.js';

export const THIRTY_DAY_WINDOW_DAYS = 30;

// Divergence between recorded implied price and Yahoo split-adjusted close
// above which we treat the jump as a stock split (catches splits as small as
// 5:4 while ignoring normal 1–2% quote-vs-chart rounding or mutual fund NAV
// timing noise).
const SPLIT_RATIO_THRESHOLD = 0.15;

function lookupDayEdits(
  edits: Map<string, DayEdits>,
  ticker: string,
  isStatic: boolean,
): DayEdits | undefined {
  return edits.get(`${isStatic ? 's' : 't'}:${ticker}`);
}

export function getThirtyDayCutoffDate(tradingDate: string): string {
  return shiftDateKey(tradingDate, -THIRTY_DAY_WINDOW_DAYS);
}

// Decide whether a ticker needs a fresh 35-day Yahoo daily-close fetch:
// either its cache is missing/stale (>1 day old), OR its cached close for the
// *previous* trading session diverges >5% from Yahoo's split-adjusted
// previousClose (self-heals daily_prices on split day without triggering on
// intraday >5% movers when daily_prices already carries today's partial close).
export function needsHistoricalRefresh(
  ticker: string,
  prevTradingDate: string,
  yesterdayStr: string,
  existingDates: Map<string, Set<string>>,
  historicalPrices: Map<string, Map<string, number>>,
  priceMap: Map<string, { previousClose: number }>,
): boolean {
  const tickerDates = existingDates.get(ticker);
  if (!tickerDates || tickerDates.size === 0) return true;
  const sortedDates = Array.from(tickerDates).sort();
  const mostRecent = sortedDates[sortedDates.length - 1];
  if (mostRecent && mostRecent < yesterdayStr) return true;

  const prevCachedClose = historicalPrices.get(ticker)?.get(prevTradingDate);
  const quotePrevClose = priceMap.get(ticker)?.previousClose;
  return (
    prevCachedClose != null
    && prevCachedClose > 0
    && quotePrevClose != null
    && quotePrevClose > 0
    && Math.abs(prevCachedClose - quotePrevClose) / quotePrevClose > 0.05
  );
}

// End-of-window timestamp for a portfolio_daily_values row:
// - 'recorded' rows are written by recordDailyValues until ET midnight, so any
//   edit before the next ET midnight landed in that row.
// - 'reconstructed'/'estimated' rows (backfill-daily-values.ts) reflect the
//   regular-session close of that date.
export function rowBoundaryMs(row: Pick<DbPortfolioDailyValue, 'date' | 'source'>): number {
  if (row.source === 'recorded') {
    return createETDate(shiftDateKey(row.date, 1), 0, 0).getTime();
  }
  return getRegularCloseTime(row.date).getTime();
}

// Tradeable tickers that appeared in recent portfolio_daily_values (within the
// 30D window) but are no longer held today — e.g. positions completely sold out
// mid-month. The snapshot refresh loads daily closes for these so exit flows
// are priced on the sale day rather than falling back to the prior close.
export function collectRemovedWindowTickers(
  dailyValues: DbPortfolioDailyValue[],
  tradingDate: string,
  currentHoldings: DbHolding[],
): string[] {
  const cutoff = getThirtyDayCutoffDate(tradingDate);
  const held = new Set(currentHoldings.filter((h) => !h.is_static).map((h) => h.ticker));
  const out = new Set<string>();
  for (const row of dailyValues) {
    if (row.date < cutoff || row.date >= tradingDate) continue;
    for (const h of row.holdings) {
      if (!h.isStatic && h.shares > 0 && !held.has(h.ticker)) {
        out.add(h.ticker);
      }
    }
  }
  return [...out];
}

// Lookup daily close on `date`, falling back to the most recent prior close.
function lookupClosePrice(
  ticker: string,
  date: string,
  historicalPrices: Map<string, Map<string, number>>,
): number | null {
  const series = historicalPrices.get(ticker);
  if (!series || series.size === 0) return null;
  const direct = series.get(date);
  if (direct != null && direct > 0) return direct;
  let bestDate: string | null = null;
  for (const d of series.keys()) {
    if (d <= date && (bestDate === null || d > bestDate)) {
      const p = series.get(d);
      if (p != null && p > 0) bestDate = d;
    }
  }
  return bestDate != null ? series.get(bestDate)! : null;
}

// Fallback split detector when historicalPrices lacks a ticker (e.g. Yahoo
// miss on a backfilled split day where share count jumped inversely to price).
function isLikelyUnloggedSplit(
  prevShares: number,
  prevValue: number,
  currShares: number,
  currValue: number,
): boolean {
  if (prevShares <= 0 || currShares <= 0 || prevValue <= 0 || currValue <= 0) return false;
  const shareRatio = currShares / prevShares;
  const prevPrice = prevValue / prevShares;
  const currPrice = currValue / currShares;
  const priceRatio = currPrice / prevPrice;
  const valueRatio = currValue / prevValue;

  const largeShareMove = Math.abs(shareRatio - 1) > 0.25;
  const largePriceMove = Math.abs(priceRatio - 1) > 0.25;
  const oppositeDirections =
    (shareRatio > 1 && priceRatio < 1) || (shareRatio < 1 && priceRatio > 1);
  const normalValueMove = valueRatio >= 0.7 && valueRatio <= 1.35;
  return largeShareMove && largePriceMove && oppositeDirections && normalValueMove;
}

function editShareDelta(e: DbHoldingsHistory): number {
  const before = Number(e.prev_shares ?? 0);
  const after = e.change_type === 'removed' ? 0 : Number(e.shares);
  return after - before;
}

function editStaticDelta(e: DbHoldingsHistory): number {
  const before = e.change_type === 'added' ? 0 : Number(e.prev_static_value ?? e.static_value ?? 0);
  const after = e.change_type === 'removed' ? 0 : Number(e.static_value ?? 0);
  return after - before;
}

function sessionWeightAt(atMs: number, dateKey: string): number {
  const openMs = createETDate(dateKey, 9, 30).getTime();
  const closeMs = getRegularCloseTime(dateKey).getTime();
  if (atMs < openMs) return 1;
  if (atMs >= closeMs) return 0;
  const session = closeMs - openMs;
  return session > 0 ? Math.min(1, Math.max(0, (closeMs - atMs) / session)) : 0;
}

function aggregateHoldings(holdings: DailyValueHolding[]): {
  staticTotal: number;
  tradeable: Map<string, { shares: number; value: number }>;
} {
  let staticTotal = 0;
  const tradeable = new Map<string, { shares: number; value: number }>();
  for (const h of holdings) {
    if (h.isStatic) {
      staticTotal += h.value;
    } else {
      const prev = tradeable.get(h.ticker);
      if (prev) {
        prev.shares += h.shares;
        prev.value += h.value;
      } else {
        tradeable.set(h.ticker, { shares: h.shares, value: h.value });
      }
    }
  }
  return { staticTotal, tradeable };
}

export interface StepFlowResult {
  netFlow: number;
  flowWeighted: number;
  // Portion of netFlow caused by unfixed stock splits (and their later share
  // count corrections) rather than real deposits/withdrawals.
  splitFlow: number;
  // Per-ticker market gain (currValue − prevValue − tickerFlow) for this step.
  tickerGains: Map<string, number>;
}

// Compute net external cash flow, Modified-Dietz weighted flow, and per-ticker
// market gains for the step from completed day `prevRow` to completed day
// `currRow`. `pendingSplitShares` tracks unfixed post-split share shortfalls
// across days so the later share-count correction isn't flagged as a deposit.
export function computeStepFlowBetweenDays(
  prevRow: DbPortfolioDailyValue,
  currRow: DbPortfolioDailyValue,
  editsInWindow: DbHoldingsHistory[],
  historicalPrices: Map<string, Map<string, number>>,
  pendingSplitShares: Map<string, number>,
): StepFlowResult {
  const prevAgg = aggregateHoldings(prevRow.holdings);
  const currAgg = aggregateHoldings(currRow.holdings);

  let netFlow = 0;
  let flowWeighted = 0;
  let splitFlow = 0;
  const tickerGains = new Map<string, number>();

  // 1. Static holdings: never earn market return, so total delta is pure flow
  //    (summing totals also cancels static renames automatically).
  const staticDelta = currAgg.staticTotal - prevAgg.staticTotal;
  if (Math.abs(staticDelta) > 1e-6) {
    netFlow += staticDelta;
    const staticEdits = editsInWindow.filter((e) => e.is_static);
    const loggedStaticDelta = staticEdits.reduce((sum, e) => sum + editStaticDelta(e), 0);
    if (staticEdits.length > 0 && Math.abs(loggedStaticDelta - staticDelta) < 0.05) {
      for (const e of staticEdits) {
        flowWeighted += editStaticDelta(e) * sessionWeightAt(Date.parse(e.recorded_at), currRow.date);
      }
    }
  }

  // 2. Tradeable holdings: detect any stock split between prevRow and currRow
  //    via Yahoo's split-adjusted daily closes, then compute per-ticker flow
  //    and market gain.
  const editsByTicker = new Map<string, DbHoldingsHistory[]>();
  for (const e of editsInWindow) {
    if (e.is_static) continue;
    const list = editsByTicker.get(e.ticker) ?? [];
    list.push(e);
    editsByTicker.set(e.ticker, list);
  }

  const allTickers = new Set<string>([
    ...prevAgg.tradeable.keys(),
    ...currAgg.tradeable.keys(),
    ...editsByTicker.keys(),
  ]);

  const openMs = createETDate(currRow.date, 9, 30).getTime();
  const closeMs = getRegularCloseTime(currRow.date).getTime();

  for (const ticker of allTickers) {
    const prev = prevAgg.tradeable.get(ticker);
    const curr = currAgg.tradeable.get(ticker);
    const prevShares = prev?.shares ?? 0;
    const currShares = curr?.shares ?? 0;
    const prevValue = prev?.value ?? 0;
    const currValue = curr?.value ?? 0;

    const prevImplied = prev && prev.shares > 0 && prev.value > 0 ? prev.value / prev.shares : null;
    const currImplied = curr && curr.shares > 0 && curr.value > 0 ? curr.value / curr.shares : null;
    const adjPrev = lookupClosePrice(ticker, prevRow.date, historicalPrices);
    const adjCurr = lookupClosePrice(ticker, currRow.date, historicalPrices);

    // Split ratio between prevRow's share basis and currRow's share basis.
    // On a 2:1 split day: prevImplied = $100, adjPrev = $50 (scale 2),
    // currImplied = $51, adjCurr = $51 (scale 1) → splitRatio = 2.0.
    // On days both before or both after a split: prevScale ≈ currScale → 1.
    let splitRatio = 1;
    if (prevImplied != null && currImplied != null && adjPrev != null && adjCurr != null) {
      const prevScale = prevImplied / adjPrev;
      const currScale = currImplied / adjCurr;
      const rawRatio = prevScale / currScale;
      if (Math.abs(rawRatio - 1) > SPLIT_RATIO_THRESHOLD) {
        splitRatio = rawRatio;
      }
    } else if (
      prevImplied != null
      && currImplied == null
      && adjPrev != null
      && adjCurr != null
    ) {
      // Position was completely sold out on currRow: price the exit in
      // prevRow's share basis using `adjCurr * (prevImplied / adjPrev)`.
      // That handles both pre-split exits and split-day exits identically.
      splitRatio = 1;
    }

    const effectivePrevShares = prevShares * splitRatio;
    const actualDelta = currShares - effectivePrevShares;

    // Exit / close price on currRow's share basis.
    let currClose = currImplied;
    if (currClose == null) {
      if (prevImplied != null && adjPrev != null && adjCurr != null) {
        // Scale Yahoo's split-adjusted close onto prevRow's share basis so
        // pre-split and split-day full exits are priced accurately.
        const prevScale = prevImplied / adjPrev;
        currClose = Math.abs(prevScale - 1) > SPLIT_RATIO_THRESHOLD ? adjCurr * prevScale : adjCurr;
      } else {
        currClose = adjCurr ?? prevImplied;
      }
    }
    const prevClose =
      (prevImplied != null ? prevImplied / splitRatio : null)
      ?? adjPrev
      ?? currClose;

    const tickerEdits = editsByTicker.get(ticker) ?? [];
    const loggedDelta = tickerEdits.reduce((sum, e) => sum + editShareDelta(e), 0);

    let tickerFlow = 0;
    let tickerWeighted = 0;

    // Case A: Non-split day where logged edits explain the actual share change
    // (including same-day round trips where both loggedDelta and actualDelta = 0).
    if (
      splitRatio === 1
      && tickerEdits.length > 0
      && Math.abs(loggedDelta - actualDelta) < 1e-6
    ) {
      for (const e of tickerEdits) {
        const delta = editShareDelta(e);
        if (Math.abs(delta) < 1e-9) continue;
        const atMs = Date.parse(e.recorded_at);
        const override =
          e.price_override != null && Number(e.price_override) > 0
            ? Number(e.price_override)
            : null;

        let tradePrice: number | null;
        let weight: number;
        if (atMs < openMs) {
          // Weekend / overnight / pre-market edit: took effect before currRow's
          // open, so it participated in 100% of currRow's session.
          tradePrice = override ?? prevClose ?? currClose;
          weight = 1;
        } else if (atMs < closeMs) {
          if (override != null) {
            tradePrice = override;
            weight = sessionWeightAt(atMs, currRow.date);
          } else {
            // Without an intraday price override we price at currRow's close
            // (0 intraday gain on the added shares), so weight must be 0 to
            // avoid diluting the return denominator.
            tradePrice = currClose;
            weight = 0;
          }
        } else {
          // Post-close edit (landed in recordDailyValues's evening window).
          tradePrice = override ?? currClose;
          weight = 0;
        }

        if (tradePrice != null && tradePrice > 0) {
          const flow = delta * tradePrice;
          tickerFlow += flow;
          tickerWeighted += flow * weight;
        }
      }
    } else if (Math.abs(actualDelta) >= 1e-9) {
      // Case B: Split day (with unfixed or fixed shares) OR unlogged share diff.
      const fallbackUnloggedSplit =
        splitRatio === 1
        && tickerEdits.length === 0
        && prev != null
        && curr != null
        && isLikelyUnloggedSplit(prev.shares, prev.value, curr.shares, curr.value);

      if (!fallbackUnloggedSplit && currClose != null && currClose > 0) {
        tickerFlow = actualDelta * currClose;
        // On a split day where DB shares weren't updated yet, record the share
        // shortfall so neither this day nor the later fix shows a fake cash-flow
        // marker on the chart.
        if (splitRatio !== 1) {
          splitFlow += tickerFlow;
          pendingSplitShares.set(ticker, (pendingSplitShares.get(ticker) ?? 0) - actualDelta);
        }
      }
    }

    // Consume any pending split share shortfall corrected on this non-split day
    // (e.g. owner updates 10 → 20 shares a day after a 2:1 split).
    if (splitRatio === 1 && Math.abs(actualDelta) >= 1e-9 && pendingSplitShares.has(ticker)) {
      const pending = pendingSplitShares.get(ticker)!;
      if (actualDelta * pending > 0) {
        const matched = Math.sign(pending) * Math.min(Math.abs(actualDelta), Math.abs(pending));
        splitFlow += tickerFlow * (matched / actualDelta);
        const remaining = pending - matched;
        if (Math.abs(remaining) < 1e-6) pendingSplitShares.delete(ticker);
        else pendingSplitShares.set(ticker, remaining);
      }
    }

    netFlow += tickerFlow;
    flowWeighted += tickerWeighted;

    const tickerGain = currValue - prevValue - tickerFlow;
    if (Number.isFinite(tickerGain)) {
      tickerGains.set(ticker, tickerGain);
    }
  }

  return { netFlow, flowWeighted, splitFlow, tickerGains };
}

export interface ComputeActual30DInput {
  dailyValues: DbPortfolioDailyValue[];
  recentEdits: DbHoldingsHistory[];
  tradingDate: string;
  tradeWindow: TradeWindow;
  dbHoldings: DbHolding[];
  snapshotHoldings: SnapshotHolding[];
  dayEdits: Map<string, DayEdits>;
  closedToday: ClosedTodayLine[];
  currentTotalValue: number;
  currentPrices: Map<string, { currentPrice: number; previousClose: number }>;
  historicalPrices: Map<string, Map<string, number>>;
}

// Compute today's total flow and per-ticker gains relative to the last
// completed prior close (`prevRow`): any pre-session/weekend diff (or live
// split adjustment) between `prevRow` and today's regular open (weight 1.0)
// plus today's in-session day-flows.ts trades.
function computeTodayStepFlow(
  prevRow: DbPortfolioDailyValue,
  input: ComputeActual30DInput,
  pendingSplitShares: Map<string, number>,
): StepFlowResult {
  const prevAgg = aggregateHoldings(prevRow.holdings);

  // Reconstruct holdings at today's regular open (before dayEdits), plus
  // current live values, current share counts, and in-session day flows.
  let openStaticTotal = 0;
  const openTradeable = new Map<string, number>();
  const currentSharesByTicker = new Map<string, number>();
  const todayValueByTicker = new Map<string, number>();
  const sessionFlowByTicker = new Map<string, number>();
  const sessionWeightedByTicker = new Map<string, number>();

  for (const h of input.dbHoldings) {
    if (h.is_static) {
      const edits = lookupDayEdits(input.dayEdits, h.ticker, true);
      openStaticTotal += edits ? edits.base : (h.static_value ?? 0);
    } else {
      const edits = lookupDayEdits(input.dayEdits, h.ticker, false);
      const baseShares = edits ? edits.base + (h.shares - edits.final) : h.shares;
      openTradeable.set(h.ticker, (openTradeable.get(h.ticker) ?? 0) + baseShares);
      currentSharesByTicker.set(h.ticker, (currentSharesByTicker.get(h.ticker) ?? 0) + h.shares);
    }
  }
  for (const h of input.snapshotHoldings) {
    if (h.isStatic) continue;
    todayValueByTicker.set(h.ticker, (todayValueByTicker.get(h.ticker) ?? 0) + h.value);
    sessionFlowByTicker.set(h.ticker, (sessionFlowByTicker.get(h.ticker) ?? 0) + (h.dayFlow ?? 0));
    sessionWeightedByTicker.set(
      h.ticker,
      (sessionWeightedByTicker.get(h.ticker) ?? 0) + (h.dayFlowWeighted ?? 0),
    );
  }
  for (const c of input.closedToday) {
    if (c.isStatic) {
      openStaticTotal += c.dayBaseValue;
    } else {
      openTradeable.set(c.ticker, (openTradeable.get(c.ticker) ?? 0) + c.baseShares);
      sessionFlowByTicker.set(c.ticker, (sessionFlowByTicker.get(c.ticker) ?? 0) + c.dayFlow);
      sessionWeightedByTicker.set(
        c.ticker,
        (sessionWeightedByTicker.get(c.ticker) ?? 0) + c.dayFlowWeighted,
      );
    }
  }

  // Edits between prevRow's boundary and today's regular open (weekend /
  // pre-market / missed-day edits).
  const prevBoundary = rowBoundaryMs(prevRow);
  const preEditsByTicker = new Map<string, DbHoldingsHistory[]>();
  for (const e of input.recentEdits) {
    if (e.is_static) continue;
    const atMs = Date.parse(e.recorded_at);
    if (atMs > prevBoundary && atMs < input.tradeWindow.start) {
      const list = preEditsByTicker.get(e.ticker) ?? [];
      list.push(e);
      preEditsByTicker.set(e.ticker, list);
    }
  }

  // Pre-session static flow (invested for 100% of today's session → weight 1).
  let preSessionFlow = openStaticTotal - prevAgg.staticTotal;
  let splitFlow = 0;
  const tickerGains = new Map<string, number>();

  const allTickers = new Set<string>([
    ...prevAgg.tradeable.keys(),
    ...openTradeable.keys(),
    ...todayValueByTicker.keys(),
    ...sessionFlowByTicker.keys(),
  ]);

  for (const ticker of allTickers) {
    const prev = prevAgg.tradeable.get(ticker);
    const prevShares = prev?.shares ?? 0;
    const prevValue = prev?.value ?? 0;
    const openShares = openTradeable.get(ticker) ?? 0;
    const prevImplied = prev && prev.shares > 0 && prev.value > 0 ? prev.value / prev.shares : null;

    const price = input.currentPrices.get(ticker);
    const quotePrevClose = price && price.previousClose > 0 ? price.previousClose : null;
    const adjPrev = lookupClosePrice(ticker, prevRow.date, input.historicalPrices);

    // Detect a split occurring between prevRow and today's session open.
    // Prefer Yahoo's split-adjusted close on prevRow.date (`adjPrev`) so a
    // multi-day gap with a large normal market move never triggers a false
    // split; fall back to `quotePrevClose` only when historicalPrices lacks it.
    let splitRatio = 1;
    const splitBase = adjPrev ?? quotePrevClose;
    if (prevImplied != null && splitBase != null) {
      const rawRatio = prevImplied / splitBase;
      if (Math.abs(rawRatio - 1) > SPLIT_RATIO_THRESHOLD) {
        splitRatio = rawRatio;
      }
    }

    const effectivePrevShares = prevShares * splitRatio;
    const actualDelta = openShares - effectivePrevShares;
    const preEdits = preEditsByTicker.get(ticker) ?? [];
    const loggedDelta = preEdits.reduce((sum, e) => sum + editShareDelta(e), 0);

    const prevClose =
      quotePrevClose
      ?? adjPrev
      ?? (prevImplied != null ? prevImplied / splitRatio : null)
      ?? (price && price.currentPrice > 0 ? price.currentPrice : null);

    let tickerPreFlow = 0;
    if (
      splitRatio === 1
      && preEdits.length > 0
      && Math.abs(loggedDelta - actualDelta) < 1e-6
    ) {
      for (const e of preEdits) {
        const delta = editShareDelta(e);
        if (Math.abs(delta) < 1e-9) continue;
        const override =
          e.price_override != null && Number(e.price_override) > 0
            ? Number(e.price_override)
            : null;
        const tradePrice = override ?? prevClose;
        if (tradePrice != null && tradePrice > 0) {
          tickerPreFlow += delta * tradePrice;
        }
      }
    } else if (Math.abs(actualDelta) >= 1e-9) {
      const fallbackSplit =
        splitRatio === 1
        && preEdits.length === 0
        && prev != null
        && openShares > 0
        && prevClose != null
        && prevClose > 0
        && isLikelyUnloggedSplit(prev.shares, prev.value, openShares, openShares * prevClose);

      if (!fallbackSplit && prevClose != null && prevClose > 0) {
        tickerPreFlow = actualDelta * prevClose;
        if (splitRatio !== 1) {
          splitFlow += tickerPreFlow;
        }
      }
    }

    preSessionFlow += tickerPreFlow;

    const tickerSessionFlow = sessionFlowByTicker.get(ticker) ?? 0;

    // Suppress fake deposit marker if today's edit corrects a pending split
    // shortfall from an earlier day in the window (or an intraday fix of
    // today's split).
    const todayShares = currentSharesByTicker.get(ticker) ?? 0;
    const totalTodayDelta = todayShares - prevShares;
    if (splitRatio === 1 && Math.abs(totalTodayDelta) >= 1e-9 && pendingSplitShares.has(ticker)) {
      const pending = pendingSplitShares.get(ticker)!;
      if (totalTodayDelta * pending > 0) {
        const matched = Math.sign(pending) * Math.min(Math.abs(totalTodayDelta), Math.abs(pending));
        splitFlow += (tickerPreFlow + tickerSessionFlow) * (matched / totalTodayDelta);
      }
    } else if (splitRatio !== 1 && Math.abs(tickerSessionFlow) > 1e-6) {
      // Intraday fix on split day itself: match session share delta against
      // the pre-session shortfall.
      const sessionDelta = todayShares - openShares;
      const shortfall = -actualDelta;
      if (sessionDelta * shortfall > 0) {
        const matched = Math.sign(shortfall) * Math.min(Math.abs(sessionDelta), Math.abs(shortfall));
        splitFlow += tickerSessionFlow * (matched / sessionDelta);
      }
    }

    const todayVal = todayValueByTicker.get(ticker) ?? 0;
    const gain = todayVal - prevValue - tickerPreFlow - tickerSessionFlow;
    if (Number.isFinite(gain)) {
      tickerGains.set(ticker, gain);
    }
  }

  // Today's in-session flows across all holdings (including static).
  let sessionFlow = 0;
  let sessionFlowWeighted = 0;
  for (const h of input.snapshotHoldings) {
    sessionFlow += h.dayFlow ?? 0;
    sessionFlowWeighted += h.dayFlowWeighted ?? 0;
  }
  for (const c of input.closedToday) {
    sessionFlow += c.dayFlow;
    sessionFlowWeighted += c.dayFlowWeighted;
  }

  return {
    netFlow: preSessionFlow + sessionFlow,
    flowWeighted: preSessionFlow + sessionFlowWeighted,
    splitFlow,
    tickerGains,
  };
}

export interface Actual30DResult {
  points: HistoryDataPoint[];
  // Trade-aware 30D dollar gain/loss per tradeable ticker (only the dollars
  // earned while shares were held during the window). Empty when `points` is
  // empty (brand-new portfolio on Day 1).
  holdingChanges: Map<string, number>;
  // Trade-aware trailing 7-calendar-day (1W) dollar gain/loss per tradeable
  // ticker, accumulated over the same steps as `computeOneWeekMetrics`.
  holdingChanges7d: Map<string, number>;
}

// Build the flow-adjusted 30D history series (with real actual dollar balances
// on the chart) and per-holding trade-aware 30D / 1W dollar gains from
// portfolio_daily_values + today's live state. Returns empty when no completed
// prior day exists yet (brand-new portfolio on Day 1).
export function computeActual30DHistory(input: ComputeActual30DInput): Actual30DResult {
  const cutoff = getThirtyDayCutoffDate(input.tradingDate);
  const oneWeekCutoff = shiftDateKey(input.tradingDate, -7);
  const holdingChanges = new Map<string, number>();
  const holdingChanges7d = new Map<string, number>();

  // Completed prior trading days inside the 30-calendar-day window, ascending
  // and deduplicated by date.
  const byDate = new Map<string, DbPortfolioDailyValue>();
  for (const row of input.dailyValues) {
    if (row.date >= cutoff && row.date < input.tradingDate) {
      byDate.set(row.date, row);
    }
  }
  const priorRows = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (priorRows.length === 0) return { points: [], holdingChanges, holdingChanges7d };

  // Anchor index for 1W: latest completed prior day on/before tradingDate - 7d
  // (falling back to index 0 when history is shorter than a week). Gains on
  // steps strictly after this anchor date compose the 1W per-holding P&L.
  let oneWeekAnchorIdx = 0;
  for (let i = 0; i < priorRows.length; i++) {
    if (priorRows[i].date <= oneWeekCutoff) oneWeekAnchorIdx = i;
  }

  // Step 1: Chain daily TWR factors and per-ticker gains across completed prior days.
  const points: HistoryDataPoint[] = [];
  const pendingSplitShares = new Map<string, number>();
  let cumFactor = 1;

  for (let i = 0; i < priorRows.length; i++) {
    const curr = priorRows[i];
    if (i === 0) {
      points.push({
        date: curr.date,
        value: curr.total_value,
        actualValue: curr.total_value,
        netFlow: 0,
        flowWeighted: 0,
        cumReturn: 0,
      });
      continue;
    }

    const prev = priorRows[i - 1];
    const startMs = rowBoundaryMs(prev);
    const endMs = rowBoundaryMs(curr);
    const editsInWindow = input.recentEdits.filter((e) => {
      const t = Date.parse(e.recorded_at);
      return t > startMs && t <= endMs;
    });

    const { netFlow, flowWeighted, splitFlow, tickerGains } = computeStepFlowBetweenDays(
      prev,
      curr,
      editsInWindow,
      input.historicalPrices,
      pendingSplitShares,
    );

    for (const [ticker, gain] of tickerGains) {
      holdingChanges.set(ticker, (holdingChanges.get(ticker) ?? 0) + gain);
      if (i > oneWeekAnchorIdx) {
        holdingChanges7d.set(ticker, (holdingChanges7d.get(ticker) ?? 0) + gain);
      }
    }

    const denom = prev.total_value + flowWeighted;
    const stepReturn =
      denom > 0 ? (curr.total_value - prev.total_value - netFlow) / denom : 0;
    const stepFactor = Number.isFinite(stepReturn) ? Math.max(1 + stepReturn, 1e-4) : 1;
    cumFactor *= stepFactor;

    points.push({
      date: curr.date,
      value: curr.total_value,
      actualValue: curr.total_value,
      netFlow,
      flowWeighted,
      cumReturn: cumFactor - 1,
      ...(Math.abs(splitFlow) > 1e-6 && { cashFlow: netFlow - splitFlow }),
    });
  }

  // Step 2: Connect the latest prior recorded close to today's live value.
  const lastPriorRow = priorRows[priorRows.length - 1];
  const {
    netFlow: todayNetFlow,
    flowWeighted: todayFlowWeighted,
    splitFlow: todaySplitFlow,
    tickerGains: todayGains,
  } = computeTodayStepFlow(lastPriorRow, input, pendingSplitShares);

  for (const [ticker, gain] of todayGains) {
    holdingChanges.set(ticker, (holdingChanges.get(ticker) ?? 0) + gain);
    holdingChanges7d.set(ticker, (holdingChanges7d.get(ticker) ?? 0) + gain);
  }

  const todayDenom = lastPriorRow.total_value + todayFlowWeighted;
  const todayReturn =
    todayDenom > 0
      ? (input.currentTotalValue - lastPriorRow.total_value - todayNetFlow) / todayDenom
      : 0;
  const todayStepFactor = Number.isFinite(todayReturn) ? Math.max(1 + todayReturn, 1e-4) : 1;
  const todayCumFactor = cumFactor * todayStepFactor;

  if (Number.isFinite(input.currentTotalValue)) {
    points.push({
      date: input.tradingDate,
      value: input.currentTotalValue,
      actualValue: input.currentTotalValue,
      netFlow: todayNetFlow,
      flowWeighted: todayFlowWeighted,
      cumReturn: todayCumFactor - 1,
      ...(Math.abs(todaySplitFlow) > 1e-6 && { cashFlow: todayNetFlow - todaySplitFlow }),
    });
  }

  return { points, holdingChanges, holdingChanges7d };
}

export interface ThirtyDayMetrics {
  change: number | null;
  changePercent: number | null;
  windowStart: string | null;
}

// Compute headline 30D $ gain (market P&L) and % return (TWR) for a given live
// or regular-session `currentValue`. Mirrored client-side in
// src/hooks/usePortfolioData.ts. Gracefully falls back to legacy anchor math
// for snapshots written before actual-history 30D shipped.
export function computeThirtyDayMetrics(
  points: HistoryDataPoint[] | null | undefined,
  currentValue: number,
): ThirtyDayMetrics {
  if (!points || points.length === 0 || !Number.isFinite(currentValue)) {
    return { change: null, changePercent: null, windowStart: null };
  }

  const first = points[0];
  const windowStart = first.date ?? null;

  // Flow-adjusted path (requires at least one completed prior day + today).
  if (
    points.length >= 2
    && typeof first.actualValue === 'number'
    && typeof points[points.length - 2].actualValue === 'number'
    && typeof points[points.length - 2].cumReturn === 'number'
  ) {
    const prev = points[points.length - 2];
    const today = points[points.length - 1];
    let totalFlows = 0;
    for (const p of points) {
      totalFlows += typeof p.netFlow === 'number' ? p.netFlow : 0;
    }

    const change = currentValue - first.actualValue - totalFlows;

    const priorFactor = 1 + prev.cumReturn!;
    const todayFlow = typeof today.netFlow === 'number' ? today.netFlow : 0;
    const todayWeighted = typeof today.flowWeighted === 'number' ? today.flowWeighted : todayFlow;
    const denom = prev.actualValue! + todayWeighted;
    const todayReturn = denom > 0 ? (currentValue - prev.actualValue! - todayFlow) / denom : 0;
    const changePercent =
      Number.isFinite(todayReturn)
        ? (priorFactor * Math.max(1 + todayReturn, 1e-4) - 1) * 100
        : null;

    return {
      change: Number.isFinite(change) ? change : null,
      changePercent: changePercent != null && Number.isFinite(changePercent) ? changePercent : null,
      windowStart,
    };
  }

  // Legacy snapshot fallback (pre-deploy snapshots without actualValue/cumReturn).
  const anchor = first.value;
  if (anchor == null || anchor <= 0) {
    return { change: null, changePercent: null, windowStart };
  }
  const change = currentValue - anchor;
  const changePercent = (change / anchor) * 100;
  return { change, changePercent, windowStart };
}

// Flow-adjusted trailing 1-week (7 calendar days) metrics sliced directly from
// `history_30d_json`. Because TWR factors multiply across steps, the sub-window
// return from anchor index `k` through the latest prior close `n - 2` is simply
// `(1 + cumReturn[n-2]) / (1 + cumReturn[k])`, then chained with today's live
// step return; market P&L subtracts only the net flows that landed after `k`.
export function computeOneWeekMetrics(
  points: HistoryDataPoint[] | null | undefined,
  currentValue: number,
  windowDays = 7,
): ThirtyDayMetrics {
  if (!points || points.length < 2 || !Number.isFinite(currentValue)) {
    return { change: null, changePercent: null, windowStart: null };
  }

  const last = points[points.length - 1];
  const lastDate = last.date;
  if (!lastDate || !/^\d{4}-\d{2}-\d{2}$/.test(lastDate)) {
    return { change: null, changePercent: null, windowStart: null };
  }
  const cutoff = shiftDateKey(lastDate, -windowDays);

  // Pick the latest completed prior day on/before `cutoff` (so a Friday close
  // anchors to the prior Friday close); if history is shorter than 7 days,
  // fall back to index 0 (still strictly before `last`).
  let anchorIdx = 0;
  for (let i = 0; i < points.length - 1; i++) {
    if (points[i].date <= cutoff) anchorIdx = i;
  }

  const anchorPoint = points[anchorIdx];
  const prev = points[points.length - 2];
  const windowStart = anchorPoint.date ?? null;

  if (
    typeof anchorPoint.actualValue === 'number'
    && typeof anchorPoint.cumReturn === 'number'
    && typeof prev.actualValue === 'number'
    && typeof prev.cumReturn === 'number'
  ) {
    let flowsAfterAnchor = 0;
    for (let i = anchorIdx + 1; i < points.length; i++) {
      flowsAfterAnchor += typeof points[i].netFlow === 'number' ? points[i].netFlow! : 0;
    }

    const change = currentValue - anchorPoint.actualValue - flowsAfterAnchor;

    const baseFactor = 1 + anchorPoint.cumReturn;
    const prevFactor = 1 + prev.cumReturn;
    const priorSubFactor = baseFactor > 0 ? prevFactor / baseFactor : 1;

    const todayFlow = typeof last.netFlow === 'number' ? last.netFlow : 0;
    const todayWeighted = typeof last.flowWeighted === 'number' ? last.flowWeighted : todayFlow;
    const denom = prev.actualValue + todayWeighted;
    const todayReturn = denom > 0 ? (currentValue - prev.actualValue - todayFlow) / denom : 0;
    const changePercent = Number.isFinite(todayReturn)
      ? (priorSubFactor * Math.max(1 + todayReturn, 1e-4) - 1) * 100
      : null;

    return {
      change: Number.isFinite(change) ? change : null,
      changePercent: changePercent != null && Number.isFinite(changePercent) ? changePercent : null,
      windowStart,
    };
  }

  const anchorVal = anchorPoint.value;
  if (anchorVal == null || anchorVal <= 0) {
    return { change: null, changePercent: null, windowStart };
  }
  const change = currentValue - anchorVal;
  return { change, changePercent: (change / anchorVal) * 100, windowStart };
}
