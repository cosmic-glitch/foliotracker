// Overnight (23/5) equity/ETF quote client + bar helpers.
//
// Isolated behind this module so swapping providers later (e.g. if Yahoo adds
// native overnight bars to v8/finance/chart, or moving to a SIP feed) is a
// single-file change.
//
// Currently backed by Yahoo Finance's batched v7 quote endpoint with
// `&overnightPrice=true` (Blue Ocean ATS / BOATS real-time feed, 8 p.m.–4 a.m.
// ET Sun–Thu). Requires cookie+crumb auth; the crumb is cached in memory and
// on disk in /tmp so the VM's 1-minute cron doesn't hit fc.yahoo.com on every
// invocation.

import fs from 'node:fs';

export interface OvernightQuote {
  price: number;
  regularMarketPrice: number | null;
  change: number | null;
  changePercent: number | null;
  // Epoch ms of the last overnight print (Yahoo's overnightMarketTime).
  tradeTime: number;
}

// Benchmarks sampled alongside portfolio holdings so the 1D benchmark overlay
// (VOO/QQQ defaults in BenchmarksContext) and US landing-page benchmark pills
// (SPY, QQQ) have matching overnight bars.
export const OVERNIGHT_BENCHMARK_TICKERS = ['SPY', 'VOO', 'QQQ'] as const;

// Yahoo's edge rate-limits certain over-used Chrome UA strings on
// /v1/test/getcrumb with HTTP 429 ("Edge: Too Many Requests"). Lead with the
// minimal UA already used by api/_lib/yahoo.ts, with a fallback UA + host pair
// in case one gets throttled.
const USER_AGENTS = [
  'Mozilla/5.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
] as const;
const YAHOO_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'] as const;
const CRUMB_CACHE_PATH = '/tmp/foliotracker-yahoo-crumb.json';
const CRUMB_TTL_MS = 6 * 60 * 60 * 1000;
const BATCH_SIZE = 100;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 2;
const INITIAL_RETRY_DELAY_MS = 1000;

// BOATS opens at 8:00 p.m. ET (1 hour before the official 9:00 p.m. ET 23/5
// exchange session). Accepting prints from 1 hour before `sessionOvernightStartMs`
// lets a ticker that printed on BOATS at 8:45 p.m. ET show up immediately at
// 9:00 p.m. while still rejecting any stale quote from prior nights (which
// ended at 4:00 a.m. ET, ≥16 hours earlier).
const PRE_ROLL_GRACE_MS = 60 * 60 * 1000;

interface CrumbCache {
  cookie: string;
  crumb: string;
  userAgent: string;
  host: string;
  fetchedAt: number;
}

let memoryCrumb: CrumbCache | null = null;

function readDiskCrumb(): CrumbCache | null {
  try {
    const raw = fs.readFileSync(CRUMB_CACHE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CrumbCache>;
    if (
      typeof parsed.cookie === 'string' &&
      typeof parsed.crumb === 'string' &&
      parsed.crumb.length > 0 &&
      typeof parsed.userAgent === 'string' &&
      parsed.userAgent.length > 0 &&
      typeof parsed.host === 'string' &&
      parsed.host.length > 0 &&
      typeof parsed.fetchedAt === 'number'
    ) {
      return {
        cookie: parsed.cookie,
        crumb: parsed.crumb,
        userAgent: parsed.userAgent,
        host: parsed.host,
        fetchedAt: parsed.fetchedAt,
      };
    }
  } catch {
    // Missing or unreadable cache file — fetch fresh below.
  }
  return null;
}

function writeDiskCrumb(cache: CrumbCache): void {
  try {
    const tmpPath = `${CRUMB_CACHE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(cache), { mode: 0o600 });
    fs.renameSync(tmpPath, CRUMB_CACHE_PATH);
  } catch {
    // Non-fatal (e.g. read-only filesystem).
  }
}

function clearCrumbCache(): void {
  memoryCrumb = null;
  try {
    fs.unlinkSync(CRUMB_CACHE_PATH);
  } catch {
    // Ignore if absent.
  }
}

function isFreshCrumb(cache: CrumbCache | null, nowMs: number): cache is CrumbCache {
  return cache !== null && nowMs - cache.fetchedAt < CRUMB_TTL_MS;
}

async function fetchFreshCrumb(): Promise<CrumbCache> {
  let lastError: Error = new Error('Yahoo getcrumb failed');

  for (const userAgent of USER_AGENTS) {
    let cookie = '';
    try {
      const initRes = await fetch('https://fc.yahoo.com', {
        headers: { 'User-Agent': userAgent },
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      const rawCookies =
        typeof initRes.headers.getSetCookie === 'function'
          ? initRes.headers.getSetCookie()
          : [initRes.headers.get('set-cookie')].filter((v): v is string => !!v);
      cookie = rawCookies
        .map((c) => c.split(';')[0]?.trim())
        .filter(Boolean)
        .join('; ');
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      continue;
    }

    if (!cookie) {
      lastError = new Error('Yahoo fc.yahoo.com returned no session cookie');
      continue;
    }

    for (const host of YAHOO_HOSTS) {
      try {
        const crumbRes = await fetch(`https://${host}/v1/test/getcrumb`, {
          headers: { 'User-Agent': userAgent, Cookie: cookie },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!crumbRes.ok) {
          lastError = new Error(`Yahoo getcrumb (${host}) failed with HTTP ${crumbRes.status}`);
          continue;
        }
        const crumb = (await crumbRes.text()).trim();
        if (!crumb || crumb.startsWith('<')) {
          lastError = new Error(`Yahoo getcrumb (${host}) returned invalid token`);
          continue;
        }

        const next: CrumbCache = { cookie, crumb, userAgent, host, fetchedAt: Date.now() };
        memoryCrumb = next;
        writeDiskCrumb(next);
        return next;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
  }

  throw lastError;
}

async function getCrumb(forceRefresh = false): Promise<CrumbCache> {
  const now = Date.now();
  if (!forceRefresh) {
    if (isFreshCrumb(memoryCrumb, now)) return memoryCrumb;
    const disk = readDiskCrumb();
    if (isFreshCrumb(disk, now)) {
      memoryCrumb = disk;
      return disk;
    }
  }
  return fetchFreshCrumb();
}

interface RawYahooV7Quote {
  symbol?: string;
  marketState?: string;
  regularMarketPrice?: number;
  overnightMarketPrice?: number;
  overnightMarketChange?: number;
  overnightMarketChangePercent?: number;
  overnightMarketTime?: number;
}

async function fetchBatch(
  symbols: string[],
  crumbCache: CrumbCache,
  attempt = 0,
  refreshedAuth = false,
): Promise<{ quotes: RawYahooV7Quote[]; auth: CrumbCache }> {
  const url =
    `https://${crumbCache.host}/v7/finance/quote` +
    `?symbols=${encodeURIComponent(symbols.join(','))}` +
    `&overnightPrice=true&crumb=${encodeURIComponent(crumbCache.crumb)}`;

  let res: Response;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': crumbCache.userAgent, Cookie: crumbCache.cookie },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    if (attempt < MAX_RETRIES) {
      await new Promise((r) => setTimeout(r, INITIAL_RETRY_DELAY_MS * 2 ** attempt));
      return fetchBatch(symbols, crumbCache, attempt + 1, refreshedAuth);
    }
    throw err;
  }

  if ((res.status === 401 || res.status === 403) && !refreshedAuth) {
    clearCrumbCache();
    const fresh = await getCrumb(true);
    return fetchBatch(symbols, fresh, attempt, true);
  }

  if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
    await new Promise((r) => setTimeout(r, INITIAL_RETRY_DELAY_MS * 2 ** attempt));
    return fetchBatch(symbols, crumbCache, attempt + 1, refreshedAuth);
  }

  if (!res.ok) {
    throw new Error(`Yahoo v7 quote error HTTP ${res.status}`);
  }

  const data = (await res.json()) as { quoteResponse?: { result?: RawYahooV7Quote[] } };
  return { quotes: data.quoteResponse?.result ?? [], auth: crumbCache };
}

// Fetch live overnight quotes for `symbols` in batched requests. Only accepts
// symbols that actually have a positive overnight print timestamped within the
// current overnight session (`tradeTime >= sessionOvernightStartMs - 1h`), so
// mutual funds, untraded tickers, and stale prior-night prints are cleanly
// omitted. Best-effort: returns an empty map on upstream failure so snapshot
// refreshes never abort.
export async function getOvernightQuotes(
  symbols: string[],
  sessionOvernightStartMs: number,
): Promise<Map<string, OvernightQuote>> {
  const results = new Map<string, OvernightQuote>();
  const unique = Array.from(new Set(symbols.map((s) => s.trim()).filter(Boolean)));
  if (unique.length === 0) return results;

  const minTradeTimeMs = sessionOvernightStartMs - PRE_ROLL_GRACE_MS;

  try {
    let auth = await getCrumb();
    for (let i = 0; i < unique.length; i += BATCH_SIZE) {
      const chunk = unique.slice(i, i + BATCH_SIZE);
      const batch = await fetchBatch(chunk, auth);
      auth = batch.auth;
      for (const q of batch.quotes) {
        if (!q.symbol) continue;
        const price = q.overnightMarketPrice;
        const rawTime = q.overnightMarketTime;
        if (
          typeof price !== 'number' ||
          !Number.isFinite(price) ||
          price <= 0 ||
          typeof rawTime !== 'number' ||
          rawTime <= 0
        ) {
          continue;
        }
        const tradeTime = rawTime * 1000;
        if (tradeTime < minTradeTimeMs) continue;

        results.set(q.symbol, {
          price,
          regularMarketPrice:
            typeof q.regularMarketPrice === 'number' && q.regularMarketPrice > 0
              ? q.regularMarketPrice
              : null,
          change:
            typeof q.overnightMarketChange === 'number' && Number.isFinite(q.overnightMarketChange)
              ? q.overnightMarketChange
              : null,
          changePercent:
            typeof q.overnightMarketChangePercent === 'number' && Number.isFinite(q.overnightMarketChangePercent)
              ? q.overnightMarketChangePercent
              : null,
          tradeTime,
        });
      }
    }
  } catch (error) {
    console.warn(`[${new Date().toISOString()}] Failed to fetch overnight quotes:`, error);
  }

  return results;
}

// Floor a Date to its UTC minute boundary as an ISO string (matching Yahoo's
// 1-minute bar timestamps and making overnight_bars upserts idempotent within
// a minute).
export function floorToMinuteIso(now: Date): string {
  return new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
}

// Bucket 1-minute sampled bars into 5-minute bars stamped at bucket start with
// the last close in each bucket — matching Yahoo's `interval=5m` convention
// (and `useBenchmarkSeries`'s +5m end-of-bar shift). Input must be sorted asc.
export function bucketToFiveMinuteBars(
  bars: Array<{ date: string; close: number }>,
): Array<{ date: string; close: number }> {
  const BUCKET_MS = 5 * 60 * 1000;
  const buckets = new Map<number, number>();
  for (const bar of bars) {
    const ms = Date.parse(bar.date);
    if (!Number.isFinite(ms) || !Number.isFinite(bar.close) || bar.close <= 0) continue;
    const bucketStart = Math.floor(ms / BUCKET_MS) * BUCKET_MS;
    buckets.set(bucketStart, Math.round(bar.close * 10_000) / 10_000);
  }
  return Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([ms, close]) => ({ date: new Date(ms).toISOString(), close }));
}

// Prepend sampled overnight bars (strictly before `preStartMs`) ahead of
// current-session intraday bars (`>= preStartMs`). Filtering both sides
// guarantees ascending timestamps even if upstream returns prior-session bars.
export function mergeOvernightAndIntradayBars(
  overnightBars: Array<{ date: string; close: number }> | undefined,
  intradayBars: Array<{ date: string; close: number }>,
  preStartMs: number,
): Array<{ date: string; close: number }> {
  if (!overnightBars || overnightBars.length === 0) return intradayBars;
  const prefix = overnightBars.filter((b) => {
    const ms = Date.parse(b.date);
    return Number.isFinite(ms) && ms < preStartMs;
  });
  if (prefix.length === 0) return intradayBars;
  const suffix = intradayBars.filter((b) => {
    const ms = Date.parse(b.date);
    return Number.isFinite(ms) && ms >= preStartMs;
  });
  if (suffix.length === 0) return prefix;
  return [...prefix, ...suffix];
}

export interface TickerOvernightChartShape {
  points: Array<{ date: string; close: number }>;
  previousClose: number | null;
  regularMarketPrice?: number | null;
  session: { overnightStart?: string; preStart: string; start: string; end: string; postEnd: string } | null;
}

// Stitch 5-minute-bucketed overnight bars into a 1D ticker chart response.
// Handles three cases cleanly:
//   1. Yahoo already returned bars for the current session (`>= preStartMs`):
//      prepend the overnight bars and mark `overnightStart` on the session.
//   2. Yahoo's bars are still from a prior session (`< preStartMs`), AND we
//      are either in the overnight window or Yahoo already rolled
//      `currentTradingPeriod` ahead of its bars (common right at 4:00 a.m. ET):
//      swap in the overnight bars anchored to `regularMarketPrice` so we never
//      concatenate today's overnight bars ahead of yesterday's daytime bars.
//   3. Otherwise (stale/mismatched trading date): leave `chart` untouched.
export function stitchTickerOvernightChart<T extends TickerOvernightChartShape>(
  chart: T,
  overnightRaw: Array<{ date: string; close: number }>,
  session: {
    overnightStart: Date;
    preStart: Date;
    regularStart: Date;
    regularEnd: Date;
    postEnd: Date;
  },
  inOvernightSession: boolean,
): T {
  if (overnightRaw.length === 0) return chart;
  const preStartMs = session.preStart.getTime();
  const overnightBars = bucketToFiveMinuteBars(overnightRaw).filter((b) => {
    const ms = Date.parse(b.date);
    return Number.isFinite(ms) && ms < preStartMs;
  });
  if (overnightBars.length === 0) return chart;

  const yahooRegularStartMs = chart.session?.start ? Date.parse(chart.session.start) : 0;
  const hasCurrentSessionBars = chart.points.some((p) => {
    const ms = Date.parse(p.date);
    return Number.isFinite(ms) && ms >= preStartMs;
  });

  if (hasCurrentSessionBars) {
    const merged = mergeOvernightAndIntradayBars(overnightBars, chart.points, preStartMs);
    return {
      ...chart,
      points: merged,
      session: chart.session
        ? { ...chart.session, overnightStart: session.overnightStart.toISOString() }
        : chart.session,
    };
  }

  if (inOvernightSession || yahooRegularStartMs >= preStartMs) {
    return {
      ...chart,
      points: overnightBars,
      previousClose: chart.regularMarketPrice ?? chart.previousClose,
      session: {
        overnightStart: session.overnightStart.toISOString(),
        preStart: session.preStart.toISOString(),
        start: session.regularStart.toISOString(),
        end: session.regularEnd.toISOString(),
        postEnd: session.postEnd.toISOString(),
      },
    };
  }

  return chart;
}

// Disk cache for finalized daytime overnight_bars on the VM: once 4:00 a.m. ET
// passes, that trading date's overnight bars never change again, so caching
// them in /tmp avoids re-reading ~20k rows from Supabase every minute all day.
// Best-effort — read-only filesystems or cold serverless functions simply fall
// back to Supabase.
const DAYTIME_BARS_CACHE_PATH = '/tmp/foliotracker-overnight-bars.json';

interface DaytimeBarsCache {
  tradingDate: string;
  tickers: string[];
  bars: Record<string, Array<{ date: string; close: number }>>;
}

export function readDaytimeOvernightBarsCache(
  tradingDate: string,
): { tickers: Set<string>; bars: Map<string, Array<{ date: string; close: number }>> } | null {
  try {
    const raw = fs.readFileSync(DAYTIME_BARS_CACHE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DaytimeBarsCache>;
    if (
      parsed.tradingDate !== tradingDate ||
      !Array.isArray(parsed.tickers) ||
      !parsed.bars ||
      typeof parsed.bars !== 'object'
    ) {
      return null;
    }
    const bars = new Map<string, Array<{ date: string; close: number }>>();
    for (const [ticker, list] of Object.entries(parsed.bars)) {
      if (Array.isArray(list)) bars.set(ticker, list);
    }
    return { tickers: new Set(parsed.tickers), bars };
  } catch {
    return null;
  }
}

export function writeDaytimeOvernightBarsCache(
  tradingDate: string,
  tickers: Iterable<string>,
  bars: Map<string, Array<{ date: string; close: number }>>,
): void {
  try {
    const payload: DaytimeBarsCache = {
      tradingDate,
      tickers: Array.from(new Set(tickers)),
      bars: Object.fromEntries(bars.entries()),
    };
    const tmpPath = `${DAYTIME_BARS_CACHE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmpPath, DAYTIME_BARS_CACHE_PATH);
  } catch {
    // Non-fatal (e.g. read-only filesystem).
  }
}

export interface OvernightPriceEntry {
  currentPrice: number;
  previousClose: number;
  changePercent: number;
}

// During the 23/5 overnight window (9 p.m.–3:59 a.m. ET), Yahoo v8 hasn't
// rolled `chartPreviousClose` yet, so its `regularMarketPrice` is the prior
// session's official close while `chartPreviousClose` is still two sessions
// ago. Re-anchor `previousClose` to `regularMarketPrice` for every instrument
// whose last regular print predates this overnight open (automatically
// preserving 24/7 crypto whose `regularMarketTime` is live).
//
// For tickers that fell back to `price_cache` (`staleTickers`):
// - If `price_cache` was already updated during tonight's overnight session
//   (`cachedUpdatedAt >= overnightStartMs`), its `previousClose` is already
//   tonight's 4 p.m. regular close and `currentPrice` is an overnight price,
//   so we MUST NOT roll it (doing so would erase the overnight move and
//   corrupt `recordDailyValues`).
// - Crypto is never rolled even on a Yahoo miss.
//
// Run BEFORE `needsHistoricalRefresh` so split-divergence checks compare
// against the right prior-session close.
// Returns a map of ticker → unrolled prior-session previousClose for every
// rolled ticker so the landing page's "At Close" switch can still display the
// last completed regular session's close-to-close move during overnight.
export function rollOvernightPreviousClose<T extends OvernightPriceEntry>(
  priceMap: Map<string, T>,
  quoteTimes: ReadonlyMap<string, number | null>,
  overnightStartMs: number,
  staleTickers: ReadonlySet<string> = new Set(),
  cachedUpdatedAt: ReadonlyMap<string, number> = new Map(),
  instrumentTypes: ReadonlyMap<string, string> = new Map(),
  skipTickers: ReadonlySet<string> = new Set(),
): Map<string, number> {
  const priorPreviousCloses = new Map<string, number>();

  for (const [ticker, price] of priceMap.entries()) {
    if (instrumentTypes.get(ticker) === 'Crypto' || skipTickers.has(ticker)) continue;

    if (staleTickers.has(ticker)) {
      const updatedAt = cachedUpdatedAt.get(ticker);
      // Already written during tonight's overnight session (or timestamp unknown):
      // keep its stored previousClose intact.
      if (updatedAt == null || updatedAt >= overnightStartMs) continue;
      if (price.previousClose > 0) priorPreviousCloses.set(ticker, price.previousClose);
      priceMap.set(ticker, {
        ...price,
        previousClose: price.currentPrice,
        changePercent: 0,
      });
      continue;
    }

    const regTime = quoteTimes.get(ticker) ?? null;
    if (regTime == null || regTime < overnightStartMs) {
      if (price.previousClose > 0) priorPreviousCloses.set(ticker, price.previousClose);
      priceMap.set(ticker, {
        ...price,
        previousClose: price.currentPrice,
        changePercent: 0,
      });
    }
  }

  return priorPreviousCloses;
}
