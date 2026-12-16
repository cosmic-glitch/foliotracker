// Daily build of the From 52W high cache (math in high-52w.ts). Kept apart
// from it so the pure math stays importable without a DB client.

import { shiftDateKey, getCurrentTradingSessionRange } from './cache.js';
import {
  getPortfolios,
  getRecentPortfolioDailyValues,
  getRecentHoldingsEdits,
  getDailyPrices,
} from './db.js';
import { getHigh52wFromRedis, setHigh52wInRedis } from './redis.js';
import {
  HIGH_52W_LOOKBACK_DAYS,
  computeHigh52wSeries,
  high52wEditsSinceIso,
  type High52wPoint,
  type High52wState,
} from './high-52w.js';

// VM-side (refresh-snapshots.ts): build every portfolio's state for the active
// trading date once — the first tick after 4 a.m. ET, when the date rolls —
// and cache it. Later ticks are one Redis read. Returns the number built
// (0 when the cache was already warm).
export async function ensureHigh52wCache(now: Date = new Date(), force = false): Promise<number> {
  const { tradingDate } = getCurrentTradingSessionRange(now);
  if (!force && (await getHigh52wFromRedis(tradingDate))) return 0;

  const cutoff = shiftDateKey(tradingDate, -HIGH_52W_LOOKBACK_DAYS);
  const [portfolios, dailyValues, edits] = await Promise.all([
    getPortfolios(),
    getRecentPortfolioDailyValues(cutoff),
    getRecentHoldingsEdits(high52wEditsSinceIso(tradingDate)),
  ]);

  const tickers = new Set<string>();
  for (const rows of dailyValues.values()) {
    for (const r of rows) for (const h of r.holdings) if (!h.isStatic) tickers.add(h.ticker);
  }
  const historicalPrices = new Map<string, Map<string, number>>();
  if (tickers.size > 0) {
    for (const p of await getDailyPrices([...tickers], HIGH_52W_LOOKBACK_DAYS + 10)) {
      const m = historicalPrices.get(p.ticker) ?? new Map<string, number>();
      m.set(p.date, Number(p.close_price));
      historicalPrices.set(p.ticker, m);
    }
  }

  const states: Record<string, High52wState> = {};
  const series: Record<string, High52wPoint[]> = {};
  for (const portfolio of portfolios) {
    const result = computeHigh52wSeries(
      dailyValues.get(portfolio.id) ?? [],
      edits.get(portfolio.id) ?? [],
      historicalPrices,
      tradingDate,
    );
    if (!result) continue;
    const { points, ...state } = result;
    states[portfolio.id] = state;
    series[portfolio.id] = points;
  }
  // An empty result is more likely a bad read than no history anywhere —
  // leave the cache cold so the next tick retries.
  if (Object.keys(states).length === 0) return 0;
  await setHigh52wInRedis(tradingDate, states, series);
  return Object.keys(states).length;
}
