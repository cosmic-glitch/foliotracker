// Daily build of the landing page's From ATH cache (math in ath.ts). Kept
// apart from it so the pure math stays importable without a DB client.

import { getCurrentTradingSessionRange } from './cache.js';
import {
  getPortfolios,
  getRecentPortfolioDailyValues,
  getRecentHoldingsEdits,
  getDailyPrices,
} from './db.js';
import { getAthFromRedis, setAthInRedis } from './redis.js';
import { computeAthState, athEditsSinceIso, type AthState } from './ath.js';

const DAY_MS = 86_400_000;

// VM-side (refresh-snapshots.ts): build every portfolio's state for the active
// trading date once — the first tick after 4 a.m. ET, when the date rolls —
// and cache it. Later ticks are one Redis read. Returns the number built
// (0 when the cache was already warm).
export async function ensureAthCache(now: Date = new Date(), force = false): Promise<number> {
  const { tradingDate } = getCurrentTradingSessionRange(now);
  if (!force && (await getAthFromRedis(tradingDate))) return 0;

  // All of Portfolio History (a few thousand rows; once a day).
  const [portfolios, dailyValues] = await Promise.all([
    getPortfolios(),
    getRecentPortfolioDailyValues('2000-01-01'),
  ]);
  let firstDate = tradingDate;
  const tickers = new Set<string>();
  for (const rows of dailyValues.values()) {
    for (const r of rows) {
      if (r.date < firstDate) firstDate = r.date;
      for (const h of r.holdings) if (!h.isStatic) tickers.add(h.ticker);
    }
  }
  const edits = await getRecentHoldingsEdits(athEditsSinceIso(firstDate));
  const historicalPrices = new Map<string, Map<string, number>>();
  if (tickers.size > 0) {
    const days = Math.ceil((now.getTime() - Date.parse(`${firstDate}T00:00:00Z`)) / DAY_MS) + 10;
    for (const p of await getDailyPrices([...tickers], days)) {
      const m = historicalPrices.get(p.ticker) ?? new Map<string, number>();
      m.set(p.date, Number(p.close_price));
      historicalPrices.set(p.ticker, m);
    }
  }

  const states: Record<string, AthState> = {};
  for (const portfolio of portfolios) {
    const state = computeAthState(
      dailyValues.get(portfolio.id) ?? [],
      edits.get(portfolio.id) ?? [],
      historicalPrices,
      tradingDate,
    );
    if (state) states[portfolio.id] = state;
  }
  // An empty result is more likely a bad read than no history anywhere —
  // leave the cache cold so the next tick retries.
  if (Object.keys(states).length === 0) return 0;
  await setAthInRedis(tradingDate, states);
  return Object.keys(states).length;
}
