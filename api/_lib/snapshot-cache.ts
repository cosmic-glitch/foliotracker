// Supabase reads of the snapshot cron, served from the VM's disk copy where
// that gives the same answer (see local-cache.ts for why and the rules).
// Only refresh-snapshots.ts turns this on (`refreshAllSnapshots({ localCache:
// true })`); Vercel paths keep reading Supabase directly.

import {
  getAllPortfolioSnapshots,
  getDailyPrices,
  getPortfolioSnapshotsByIds,
  getPortfolioSnapshotStamps,
  getRecentPortfolioDailyValues,
  type DbDailyPrice,
  type DbPortfolioDailyValue,
  type DbPortfolioSnapshot,
} from './db.js';
import { readCacheFile, writeCacheFile } from './local-cache.js';

// ---------------------------------------------------------------------------
// Previous snapshots
// ---------------------------------------------------------------------------
const SNAPSHOTS_FILE = 'snapshots.json';

// The snapshots as they are in Supabase now: the local copy, with any row that
// was written elsewhere since (a UI create/edit refreshes on Vercel) or that
// the copy lacks re-read from Supabase.
export async function loadPreviousSnapshots(): Promise<DbPortfolioSnapshot[]> {
  const local = await readCacheFile<DbPortfolioSnapshot[]>(SNAPSHOTS_FILE);
  if (!local) return getAllPortfolioSnapshots();

  const stamps = await getPortfolioSnapshotStamps();
  const localById = new Map(local.map((s) => [s.portfolio_id, s]));
  const changed: string[] = [];
  for (const [id, updatedAt] of stamps) {
    const mine = localById.get(id);
    if (!mine || Date.parse(mine.updated_at) !== Date.parse(updatedAt)) changed.push(id);
  }
  const fresh = new Map((await getPortfolioSnapshotsByIds(changed)).map((s) => [s.portfolio_id, s]));
  const out: DbPortfolioSnapshot[] = [];
  for (const id of stamps.keys()) {
    const snap = fresh.get(id) ?? localById.get(id);
    if (snap) out.push(snap);
  }
  if (changed.length > 0) console.log(`[local-cache] re-read ${changed.length} changed snapshot(s): ${changed.join(', ')}`);
  return out;
}

export async function savePreviousSnapshots(snapshots: DbPortfolioSnapshot[]): Promise<void> {
  await writeCacheFile(SNAPSHOTS_FILE, snapshots);
}

// ---------------------------------------------------------------------------
// daily_prices
// ---------------------------------------------------------------------------
const DAILY_PRICES_FILE = 'daily-prices.json';

interface DailyPricesFile {
  tradingDate: string; // reloaded in full when the trading date rolls
  tickers: string[]; // tickers read from Supabase (so a ticker with no rows isn't re-read every tick)
  rows: DbDailyPrice[];
}

export class DailyPriceCache {
  private constructor(
    private readonly tradingDate: string,
    private readonly tickers: Set<string>,
    private readonly rows: Map<string, DbDailyPrice>,
    private dirty: boolean,
  ) {}

  // Same result as getDailyPrices(tickers, days): from the copy loaded for
  // this trading date, plus a Supabase read of tickers the copy hasn't seen.
  static async load(tradingDate: string, tickers: string[], days: number): Promise<{
    cache: DailyPriceCache;
    prices: DbDailyPrice[];
  }> {
    const file = await readCacheFile<DailyPricesFile>(DAILY_PRICES_FILE);
    const cache = file && file.tradingDate === tradingDate
      ? new DailyPriceCache(tradingDate, new Set(file.tickers), new Map(file.rows.map((r) => [rowKey(r.ticker, r.date), r])), false)
      : new DailyPriceCache(tradingDate, new Set(), new Map(), true);

    const missing = tickers.filter((t) => !cache.tickers.has(t));
    if (missing.length > 0) {
      for (const row of await getDailyPrices(missing, days)) cache.rows.set(rowKey(row.ticker, row.date), row);
      for (const t of missing) cache.tickers.add(t);
      cache.dirty = true;
    }

    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);
    const startDateStr = startDate.toISOString().split('T')[0];
    const wanted = new Set(tickers);
    const prices = Array.from(cache.rows.values())
      .filter((r) => wanted.has(r.ticker) && r.date >= startDateStr)
      .sort((a, b) => (a.date === b.date ? a.ticker.localeCompare(b.ticker) : a.date.localeCompare(b.date)));
    return { cache, prices };
  }

  // Mirror of a daily_prices upsert the cron just made, rounded the way the
  // column (DECIMAL(12,4)) stores it so later reads match Supabase's.
  set(ticker: string, date: string, closePrice: number): void {
    const stored = Math.round(closePrice * 1e4) / 1e4;
    this.rows.set(rowKey(ticker, date), { ticker, date, close_price: stored });
    this.dirty = true;
  }

  async save(): Promise<void> {
    if (!this.dirty) return;
    // Drop rows well outside any 35-day window so the file doesn't grow forever.
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 60);
    const cutoffStr = cutoff.toISOString().split('T')[0];
    await writeCacheFile<DailyPricesFile>(DAILY_PRICES_FILE, {
      tradingDate: this.tradingDate,
      tickers: Array.from(this.tickers),
      rows: Array.from(this.rows.values()).filter((r) => r.date >= cutoffStr),
    });
  }
}

function rowKey(ticker: string, date: string): string {
  return `${ticker}|${date}`;
}

// ---------------------------------------------------------------------------
// portfolio_daily_values
// ---------------------------------------------------------------------------
const DAILY_VALUES_FILE = 'daily-values.json';

interface DailyValuesFile {
  sinceDate: string; // the 30-day cutoff it was loaded for; reloaded when it moves
  rows: DbPortfolioDailyValue[];
}

// Same result as getRecentPortfolioDailyValues(sinceDate): the copy loaded for
// this cutoff (it moves with the trading date), else a full (strict) read.
export async function loadRecentDailyValues(sinceDate: string): Promise<Map<string, DbPortfolioDailyValue[]>> {
  const file = await readCacheFile<DailyValuesFile>(DAILY_VALUES_FILE);
  let rows: DbPortfolioDailyValue[];
  if (file && file.sinceDate === sinceDate) {
    rows = file.rows;
  } else {
    const fetched = await getRecentPortfolioDailyValues(sinceDate, undefined, true);
    rows = Array.from(fetched.values()).flat();
    await writeCacheFile<DailyValuesFile>(DAILY_VALUES_FILE, { sinceDate, rows });
  }
  return groupDailyValues(rows);
}

// Mirror of recordDailyValues's upsert (last write of the evening wins).
// With no copy yet there's nothing to keep in step: the next tick reads fresh.
export async function mergeRecordedDailyValues(written: DbPortfolioDailyValue[]): Promise<void> {
  if (written.length === 0) return;
  const file = await readCacheFile<DailyValuesFile>(DAILY_VALUES_FILE);
  if (!file) return;
  const byKey = new Map(file.rows.map((r) => [`${r.portfolio_id}|${r.date}`, r]));
  for (const r of written) {
    // total_value is DECIMAL(16,2) in Supabase; store it as a read would return it.
    if (r.date >= file.sinceDate) {
      byKey.set(`${r.portfolio_id}|${r.date}`, { ...r, total_value: Math.round(r.total_value * 100) / 100 });
    }
  }
  await writeCacheFile<DailyValuesFile>(DAILY_VALUES_FILE, { sinceDate: file.sinceDate, rows: Array.from(byKey.values()) });
}

// Grouped by portfolio in ascending date order, like the Supabase read.
function groupDailyValues(rows: DbPortfolioDailyValue[]): Map<string, DbPortfolioDailyValue[]> {
  const sorted = [...rows].sort((a, b) =>
    a.date === b.date ? a.portfolio_id.localeCompare(b.portfolio_id) : a.date.localeCompare(b.date),
  );
  const out = new Map<string, DbPortfolioDailyValue[]>();
  for (const row of sorted) {
    const list = out.get(row.portfolio_id) ?? [];
    list.push(row);
    out.set(row.portfolio_id, list);
  }
  return out;
}
