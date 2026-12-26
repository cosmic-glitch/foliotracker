#!/usr/bin/env npx tsx
/**
 * Market pulse — gate + deterministic input for scripts/generate-pulse.sh.
 *
 * Gate: exits 10 (wrapper treats as "skip") outside the generation window —
 * trading days from 60 min before the open through 30 min after the close
 * (early-close aware, via isMarketOpen's NYSE calendar). The crontab fires at
 * :05/:35 every weekday, so that yields 8:35, 9:05, … 16:05 ET (13:05 on half
 * days) — five past, so the close edition sees settled closing prints and the
 * 8:30/10:00 data releases are already out. --force bypasses it.
 *
 * Input: writes scripts/pulse-output/input.json — index / futures / rates /
 * commodity quotes straight from Yahoo, the landing page's movers strip (the
 * big moves in names this group holds), Yahoo headlines for those movers, plus
 * today's earlier pulses. The model takes every number from this file and uses
 * the headlines and web search only for the *why*: the prototype showed
 * search-sourced figures disagreeing between two reads of the same page.
 *
 * Usage:
 *   set -a; source .env.local; set +a && npx tsx scripts/prepare-pulse-input.ts [--force]
 */

import fs from 'fs';
import path from 'path';
import { getMultipleQuotes, getTickerNews } from '../api/_lib/yahoo.js';
import {
  getMarketStatus,
  getPreviousSessionClose,
  isMarketOpen,
  isTradingDate,
  shiftDateKey,
} from '../api/_lib/cache.js';
import { getRecentMarketPulses, getUpcomingEvents } from '../api/_lib/db.js';

const OUT_PATH = 'scripts/pulse-output/input.json';
const SKIP_EXIT_CODE = 10;
// The landing page's own payload, so the pulse talks about the same movers the
// strip beside it shows (computeMarketMovers in api/portfolios.ts).
const MOVERS_URL = 'https://foliotracker.pro/api/portfolios';

const MINUTE = 60_000;
const POST_AH_MIN_MOVER_ABS_PCT = 1.5;

type PulseEdition = 'intraday' | 'post-ah' | 'week-in-review';

function getETClock(now: Date): { dateKey: string; minutesFromMidnight: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  const dateKey = `${get('year')}-${get('month')}-${get('day')}`;
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  return { dateKey, minutesFromMidnight: hour * 60 + minute };
}

// Which pulse slot this tick belongs to (or null to skip):
// - Intraday window: trading days 60m before open → 30m after regular close
//   (8:35–16:05 ET; 8:35–13:05 ET on half-days). If it's the final post-close
//   tick before a weekend or holiday, tag it `week-in-review` so weekend
//   check-ins read a crisp weekly wrap + next catalyst instead of stale copy.
// - Post-AH wrap: 20:00–20:29 ET on trading days followed by another trading
//   day (never pre-weekend/pre-holiday, so it doesn't overwrite week-in-review)
//   for Asia/Europe morning readers — gated downstream on at least one extended
//   mover clearing ±1.5%.
function detectEdition(now: Date): PulseEdition | null {
  const inRegularWindow =
    isMarketOpen(now) ||
    isMarketOpen(new Date(now.getTime() + 60 * MINUTE)) ||
    isMarketOpen(new Date(now.getTime() - 30 * MINUTE));

  const et = getETClock(now);
  const nextDayClosed = !isTradingDate(shiftDateKey(et.dateKey, 1));
  if (inRegularWindow) {
    const justClosed = !isMarketOpen(now) && isMarketOpen(new Date(now.getTime() - 30 * MINUTE));
    if (justClosed && nextDayClosed) return 'week-in-review';
    return 'intraday';
  }

  if (
    isTradingDate(et.dateKey) &&
    !nextDayClosed &&
    et.minutesFromMidnight >= 20 * 60 &&
    et.minutesFromMidnight < 20 * 60 + 30
  ) {
    return 'post-ah';
  }

  return null;
}

// Yield indices quote the yield in percent; their move is reported in basis
// points rather than as a % of the yield.
const SYMBOLS: { symbol: string; label: string; kind: 'index' | 'future' | 'yield' | 'other' }[] = [
  { symbol: '^GSPC', label: 'S&P 500', kind: 'index' },
  { symbol: '^IXIC', label: 'Nasdaq Composite', kind: 'index' },
  { symbol: '^DJI', label: 'Dow Jones', kind: 'index' },
  { symbol: '^RUT', label: 'Russell 2000', kind: 'index' },
  { symbol: 'ES=F', label: 'S&P 500 futures', kind: 'future' },
  { symbol: 'NQ=F', label: 'Nasdaq 100 futures', kind: 'future' },
  { symbol: '^VIX', label: 'VIX', kind: 'other' },
  { symbol: '^TNX', label: '10-year Treasury yield', kind: 'yield' },
  { symbol: 'DX-Y.NYB', label: 'US dollar index', kind: 'other' },
  { symbol: 'CL=F', label: 'WTI crude', kind: 'other' },
  { symbol: 'GC=F', label: 'Gold', kind: 'other' },
  { symbol: 'BTC-USD', label: 'Bitcoin', kind: 'other' },
];

const round = (n: number, dp: number) => Math.round(n * 10 ** dp) / 10 ** dp;

function etTime(d: Date): string {
  return d.toLocaleString('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

interface ApiMover {
  ticker: string;
  name: string;
  changePercent: number;
  holders: string[];
}

interface ApiBenchmarkRow {
  ticker: string;
  label: string;
  oneWeekChangePercent?: number | null;
  regularOneWeekChangePercent?: number | null;
}

// Best-effort: a down API shouldn't cost the pulse, just its stock angle.
async function fetchLandingSnapshot(): Promise<{
  regularSession: { ticker: string; name: string; changePercent: number; heldBy: number }[];
  extendedHours: { ticker: string; name: string; changePercent: number; heldBy: number }[] | null;
  spyOneWeekChangePercent: number | null;
}> {
  const shape = (ms: ApiMover[]) =>
    ms.map((m) => ({
      ticker: m.ticker,
      name: m.name,
      changePercent: round(m.changePercent, 2),
      heldBy: m.holders.length,
    }));
  try {
    const res = await fetch(MOVERS_URL, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    const { movers, benchmarks } = payload as {
      movers?: { regular: ApiMover[]; extended: ApiMover[]; extendedBasis?: string };
      benchmarks?: ApiBenchmarkRow[];
    };

    const spyBench = (benchmarks ?? []).find((b) => b.ticker === 'SPY');
    const rawSpy1w = spyBench?.regularOneWeekChangePercent ?? spyBench?.oneWeekChangePercent;
    const spyOneWeekChangePercent =
      typeof rawSpy1w === 'number'
        ? round(rawSpy1w, 2)
        : null;

    return {
      regularSession: shape(movers?.regular ?? []),
      // `extended` is only its own ranking when extendedBasis says so; otherwise
      // it's a copy of `regular`.
      extendedHours: movers?.extendedBasis === 'extended-only' ? shape(movers.extended ?? []) : null,
      spyOneWeekChangePercent,
    };
  } catch (err) {
    console.warn(`prepare-pulse: landing fetch failed (${err instanceof Error ? err.message : err}); continuing without`);
    return {
      regularSession: [],
      extendedHours: null,
      spyOneWeekChangePercent: null,
    };
  }
}

// Headlines per mover, published since the last regular close, so the model
// gets the "why" with a trustworthy date attached. Web search alone kept missing
// these: results are undated titles, and the matching pages were often
// paywalled or showed no date, so rule 3 dropped the stock. Kept: articles whose
// main subject is the ticker, or whose title names it ("…; Broadcom Rises" in a
// TSMC story). Best-effort per ticker.
const NEWS_TICKERS_MAX = 8;
const NEWS_PER_TICKER = 5;

async function fetchMoverNews(
  movers: { ticker: string; name: string }[],
  since: Date,
): Promise<Record<string, { publishedET: string; publisher: string; title: string; url: string }[]>> {
  const unique = [...new Map(movers.map((m) => [m.ticker, m])).values()].slice(0, NEWS_TICKERS_MAX);
  const entries = await Promise.all(unique.map(async ({ ticker, name }) => {
    // Company name case-insensitively ("NVIDIA" vs "Nvidia"); the ticker only
    // as written, so APP doesn't match "app".
    const word = (w: string, flags = '') => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, flags);
    const firstWord = name.replace(/^The\s+/, '').split(/[\s,.]+/)[0];
    const named = (title: string) => word(ticker).test(title) || (firstWord.length > 2 && word(firstWord, 'i').test(title));
    try {
      const items = (await getTickerNews(ticker))
        .filter((a) => a.publishedAt >= since && (a.relatedTickers[0] === ticker || named(a.title)))
        .slice(0, NEWS_PER_TICKER)
        .map((a) => ({ publishedET: etTime(a.publishedAt), publisher: a.publisher, title: a.title, url: a.link }));
      return [ticker, items] as const;
    } catch (err) {
      console.warn(`prepare-pulse: news fetch for ${ticker} failed (${err instanceof Error ? err.message : err})`);
      return [ticker, []] as const;
    }
  }));
  return Object.fromEntries(entries.filter(([, items]) => items.length));
}

async function main(): Promise<void> {
  const now = new Date();
  const force = process.argv.includes('--force');
  const detected = detectEdition(now);
  if (!force && !detected) {
    console.log(`[${now.toISOString()}] prepare-pulse: outside window, skipping`);
    process.exit(SKIP_EXIT_CODE);
  }
  const edition: PulseEdition = detected ?? 'intraday';

  const [quotes, landing] = await Promise.all([
    getMultipleQuotes(SYMBOLS.map((s) => s.symbol)),
    fetchLandingSnapshot(),
  ]);
  const movers = {
    regularSession: landing.regularSession,
    extendedHours: landing.extendedHours,
  };

  // Post-AH wrap only runs when after-hours actually produced a notable move
  // (e.g. an earnings reaction or major headline), so quiet evenings stay calm.
  if (edition === 'post-ah' && !force) {
    const biggestAh = Math.max(
      0,
      ...(movers.extendedHours ?? []).map((m) => Math.abs(m.changePercent)),
    );
    if (biggestAh < POST_AH_MIN_MOVER_ABS_PCT) {
      console.log(`[${now.toISOString()}] prepare-pulse: quiet after-hours (max ${biggestAh.toFixed(2)}%), skipping post-ah wrap`);
      process.exit(SKIP_EXIT_CODE);
    }
  }
  const market = SYMBOLS.flatMap(({ symbol, label, kind }) => {
    const q = quotes.get(symbol);
    if (!q) return [];
    return [{
      symbol,
      label,
      kind,
      price: round(q.currentPrice, 2),
      previousClose: round(q.previousClose, 2),
      ...(kind === 'yield'
        ? { changeBps: round((q.currentPrice - q.previousClose) * 100, 1) }
        : { changePercent: round(q.changePercent, 2) }),
      quoteTimeET: q.regularMarketTime ? etTime(new Date(q.regularMarketTime)) : null,
    }];
  });

  if (!market.some((m) => m.symbol === '^GSPC')) {
    throw new Error('No S&P 500 quote from Yahoo — refusing to generate a pulse without market data');
  }

  const moverNews = await fetchMoverNews(
    [...(movers.extendedHours ?? []), ...movers.regularSession],
    getPreviousSessionClose(now),
  );

  // Today's earlier pulses (newest first) so the next one can say what changed
  // instead of repeating itself. "Today" = the same ET calendar date.
  const todayET = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const earlier = (await getRecentMarketPulses(20))
    .filter((p) => new Date(p.generated_at).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) === todayET)
    .map((p) => ({ at: etTime(new Date(p.generated_at)), headline: p.headline, body: p.body }));

  // Week-in-review context (Friday / pre-holiday close): next week's top
  // catalyst + weekly index/group read so weekend visitors get a fresh wrap.
  let weeklySummary:
    | {
        spyOneWeekChangePercent: number | null;
        nextCatalyst: { date: string; title: string } | null;
      }
    | undefined;
  if (edition === 'week-in-review') {
    const upcoming = await getUpcomingEvents().catch(() => []);
    // Strictly after today (ET): at 16:05 ET Friday, UTC is still Friday so
    // `getUpcomingEvents()` still includes Friday morning's already-passed events.
    const nextEvent = upcoming.find((e) => e.event_date > todayET);
    weeklySummary = {
      spyOneWeekChangePercent: landing.spyOneWeekChangePercent,
      nextCatalyst: nextEvent ? { date: nextEvent.event_date, title: nextEvent.title } : null,
    };
  }

  const input = {
    nowET: etTime(now),
    edition,
    marketStatus: getMarketStatus(now),
    market,
    movers,
    moverNews,
    ...(weeklySummary && { weeklySummary }),
    earlierPulsesToday: earlier,
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(input, null, 2) + '\n');
  console.log(`[${now.toISOString()}] prepare-pulse: wrote ${OUT_PATH} (edition=${edition}, ${market.length} quotes, ${movers.regularSession.length} movers, ${Object.keys(moverNews).length} with news, ${earlier.length} earlier pulses, status=${input.marketStatus})`);
}

main().catch((err) => {
  console.error('prepare-pulse failed:', err);
  process.exit(1);
});
