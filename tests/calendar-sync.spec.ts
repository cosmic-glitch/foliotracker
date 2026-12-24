import { test, expect } from '@playwright/test';
import {
  MARKET_HOLIDAYS as API_HOLIDAYS,
  MARKET_EARLY_CLOSES as API_EARLY_CLOSES,
  getMarketStatus as apiGetMarketStatus,
  isOvernight as apiIsOvernight,
  isLiveMarketSession as apiIsLiveMarketSession,
  getCurrentTradingSessionRange,
  getDailyValueRecordDate,
} from '../api/_lib/cache';
import {
  MARKET_HOLIDAYS as CLIENT_HOLIDAYS,
  MARKET_EARLY_CLOSES as CLIENT_EARLY_CLOSES,
  getMarketStatus as clientGetMarketStatus,
  isOvernight as clientIsOvernight,
  isLiveMarketSession as clientIsLiveMarketSession,
  getPollIntervalMs,
  getSessionDateKeyForTimestamp,
  getIntradaySessionBounds,
} from '../src/lib/market-hours';
import {
  floorToMinuteIso,
  bucketToFiveMinuteBars,
  mergeOvernightAndIntradayBars,
  rollOvernightPreviousClose,
  stitchTickerOvernightChart,
} from '../api/_lib/overnight';

// The NYSE market calendar is intentionally duplicated across the serverless
// API (api/_lib/cache.ts) and the Vite client (src/lib/market-hours.ts) because
// they are separate build targets with no shared module. These checks fail the
// moment the two copies drift apart, so an annual update to one side that
// forgets the other gets caught instead of silently shipping.
//
// Pure logic — no browser needed. Run with: npx playwright test calendar-sync
test.describe('NYSE market calendar', () => {
  test('holiday set is identical between API and client copies', () => {
    expect([...API_HOLIDAYS].sort()).toEqual([...CLIENT_HOLIDAYS].sort());
  });

  test('early-close map is identical between API and client copies', () => {
    const sortEntries = (m: ReadonlyMap<string, number>) =>
      [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    expect(sortEntries(API_EARLY_CLOSES)).toEqual(sortEntries(CLIENT_EARLY_CLOSES));
  });

  test('every calendar date is a well-formed YYYY-MM-DD key', () => {
    const keys = [...API_HOLIDAYS, ...API_EARLY_CLOSES.keys()];
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(key, `malformed date key: ${key}`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  test('early-close times fall between the open and the normal close', () => {
    for (const [date, mins] of API_EARLY_CLOSES) {
      expect(mins, `early close ${date} not after 9:30`).toBeGreaterThan(9 * 60 + 30);
      expect(mins, `early close ${date} not before 16:00`).toBeLessThan(16 * 60);
    }
  });

  test('no date is both a full holiday and an early close', () => {
    for (const date of API_EARLY_CLOSES.keys()) {
      expect(API_HOLIDAYS.has(date), `${date} is listed as both`).toBe(false);
    }
  });
});

test.describe('23/5 overnight session calendar & parity', () => {
  const cases: Array<{
    label: string;
    iso: string;
    expectedStatus: 'open' | 'pre-market' | 'after-hours' | 'overnight' | 'closed';
    expectedTradingDate: string;
  }> = [
    // Normal Sunday → Monday rollover (Dec 6–7, 2026 EST = UTC-5)
    { label: 'Sun 8:30pm ET (weekend)', iso: '2026-12-07T01:30:00Z', expectedStatus: 'closed', expectedTradingDate: '2026-12-04' },
    { label: 'Sun 9:00pm ET (overnight open)', iso: '2026-12-07T02:00:00Z', expectedStatus: 'overnight', expectedTradingDate: '2026-12-07' },
    { label: 'Mon 12:00am ET (midnight boundary)', iso: '2026-12-07T05:00:00Z', expectedStatus: 'overnight', expectedTradingDate: '2026-12-07' },
    { label: 'Mon 12:30am ET (midnight hour)', iso: '2026-12-07T05:30:00Z', expectedStatus: 'overnight', expectedTradingDate: '2026-12-07' },
    { label: 'Mon 3:59am ET (end of overnight)', iso: '2026-12-07T08:59:00Z', expectedStatus: 'overnight', expectedTradingDate: '2026-12-07' },
    { label: 'Mon 4:00am ET (pre-market open)', iso: '2026-12-07T09:00:00Z', expectedStatus: 'pre-market', expectedTradingDate: '2026-12-07' },
    { label: 'Mon 9:30am ET (regular open)', iso: '2026-12-07T14:30:00Z', expectedStatus: 'open', expectedTradingDate: '2026-12-07' },
    { label: 'Mon 4:00pm ET (after-hours open)', iso: '2026-12-07T21:00:00Z', expectedStatus: 'after-hours', expectedTradingDate: '2026-12-07' },
    { label: 'Mon 8:00pm ET (1h maintenance pause)', iso: '2026-12-08T01:00:00Z', expectedStatus: 'closed', expectedTradingDate: '2026-12-07' },
    { label: 'Mon 8:59pm ET (end of pause)', iso: '2026-12-08T01:59:00Z', expectedStatus: 'closed', expectedTradingDate: '2026-12-07' },
    { label: 'Mon 9:00pm ET (Tue overnight open)', iso: '2026-12-08T02:00:00Z', expectedStatus: 'overnight', expectedTradingDate: '2026-12-08' },
    // Friday close → weekend
    { label: 'Fri 8:00pm ET (weekend close)', iso: '2026-12-12T01:00:00Z', expectedStatus: 'closed', expectedTradingDate: '2026-12-11' },
    { label: 'Fri 9:30pm ET (no Fri overnight)', iso: '2026-12-12T02:30:00Z', expectedStatus: 'closed', expectedTradingDate: '2026-12-11' },
    { label: 'Sat 10:00pm ET (no Sat overnight)', iso: '2026-12-13T03:00:00Z', expectedStatus: 'closed', expectedTradingDate: '2026-12-11' },
    // Christmas Eve early close (Thu Dec 24, 2026) + Christmas (Fri Dec 25, 2026)
    { label: 'Thu Dec 24 12:59pm ET (early-close open)', iso: '2026-12-24T17:59:00Z', expectedStatus: 'open', expectedTradingDate: '2026-12-24' },
    { label: 'Thu Dec 24 1:00pm ET (early-close AH)', iso: '2026-12-24T18:00:00Z', expectedStatus: 'after-hours', expectedTradingDate: '2026-12-24' },
    { label: 'Thu Dec 24 9:30pm ET (holiday eve — closed)', iso: '2026-12-25T02:30:00Z', expectedStatus: 'closed', expectedTradingDate: '2026-12-24' },
    { label: 'Fri Dec 25 1:00am ET (holiday — closed)', iso: '2026-12-25T06:00:00Z', expectedStatus: 'closed', expectedTradingDate: '2026-12-24' },
    { label: 'Fri Dec 25 9:30pm ET (Fri holiday night — closed)', iso: '2026-12-26T02:30:00Z', expectedStatus: 'closed', expectedTradingDate: '2026-12-24' },
    { label: 'Sun Dec 27 9:00pm ET (resumes for Mon Dec 28)', iso: '2026-12-28T02:00:00Z', expectedStatus: 'overnight', expectedTradingDate: '2026-12-28' },
    // Monday holiday (MLK Day Mon Jan 18, 2027)
    { label: 'Sun Jan 17 9:30pm ET (before Mon holiday — closed)', iso: '2027-01-18T02:30:00Z', expectedStatus: 'closed', expectedTradingDate: '2027-01-15' },
    { label: 'Mon Jan 18 1:00am ET (MLK Day — closed)', iso: '2027-01-18T06:00:00Z', expectedStatus: 'closed', expectedTradingDate: '2027-01-15' },
    { label: 'Mon Jan 18 9:00pm ET (holiday night opens Tue)', iso: '2027-01-19T02:00:00Z', expectedStatus: 'overnight', expectedTradingDate: '2027-01-19' },
    { label: 'Tue Jan 19 1:00am ET (Tue overnight)', iso: '2027-01-19T06:00:00Z', expectedStatus: 'overnight', expectedTradingDate: '2027-01-19' },
    // DST spring-forward Sunday night (Mar 8, 2026 EDT = UTC-4)
    { label: 'DST Sun Mar 8 9:00pm EDT', iso: '2026-03-09T01:00:00Z', expectedStatus: 'overnight', expectedTradingDate: '2026-03-09' },
  ];

  for (const c of cases) {
    test(`${c.label}`, () => {
      const now = new Date(c.iso);
      expect(apiGetMarketStatus(now)).toBe(c.expectedStatus);
      expect(clientGetMarketStatus(now)).toBe(c.expectedStatus);
      expect(apiIsOvernight(now)).toBe(c.expectedStatus === 'overnight');
      expect(clientIsOvernight(now)).toBe(c.expectedStatus === 'overnight');
      expect(apiIsLiveMarketSession(now)).toBe(c.expectedStatus !== 'closed');
      expect(clientIsLiveMarketSession(now)).toBe(c.expectedStatus !== 'closed');
      expect(getCurrentTradingSessionRange(now).tradingDate).toBe(c.expectedTradingDate);
    });
  }

  test('recordDailyValues stays anchored to closing calendar day through ET midnight', () => {
    // Mon Dec 7 9:30pm ET: tradingDate rolled to Tue Dec 8, but daily values
    // must still record Mon Dec 7's closing figures for late fund NAVs.
    const mon930pm = new Date('2026-12-08T02:30:00Z');
    expect(getCurrentTradingSessionRange(mon930pm).tradingDate).toBe('2026-12-08');
    expect(getDailyValueRecordDate(mon930pm)).toBe('2026-12-07');
    // Past ET midnight (Tue 12:05am ET): recording window ends.
    const tue1205am = new Date('2026-12-08T05:05:00Z');
    expect(getDailyValueRecordDate(tue1205am)).toBeNull();
  });

  test('client poll interval matches 1m daytime / 5m overnight / 30m closed', () => {
    expect(getPollIntervalMs(new Date('2026-12-07T15:00:00Z'))).toBe(60_000);       // open
    expect(getPollIntervalMs(new Date('2026-12-07T10:00:00Z'))).toBe(60_000);       // pre-market
    expect(getPollIntervalMs(new Date('2026-12-07T22:00:00Z'))).toBe(60_000);       // after-hours
    expect(getPollIntervalMs(new Date('2026-12-08T02:30:00Z'))).toBe(5 * 60_000);   // overnight
    expect(getPollIntervalMs(new Date('2026-12-08T01:30:00Z'))).toBe(30 * 60_000);  // 8–9pm pause
  });

  test('intraday session date & bounds handle midnight crossing and early closes', () => {
    // Sun Dec 6 9:05pm ET belongs to Mon Dec 7
    expect(getSessionDateKeyForTimestamp(Date.parse('2026-12-07T02:05:00Z'))).toBe('2026-12-07');
    // Mon Dec 7 1:05am ET belongs to Mon Dec 7
    expect(getSessionDateKeyForTimestamp(Date.parse('2026-12-07T06:05:00Z'))).toBe('2026-12-07');
    // Mon Dec 7 7:59pm ET belongs to Mon Dec 7
    expect(getSessionDateKeyForTimestamp(Date.parse('2026-12-08T00:59:00Z'))).toBe('2026-12-07');

    const bounds = getIntradaySessionBounds('2026-12-07');
    expect(new Date(bounds.overnightStart).toISOString()).toBe('2026-12-07T02:00:00.000Z');
    expect(new Date(bounds.preStart).toISOString()).toBe('2026-12-07T09:00:00.000Z');
    expect(new Date(bounds.regularStart).toISOString()).toBe('2026-12-07T14:30:00.000Z');
    expect(new Date(bounds.regularEnd).toISOString()).toBe('2026-12-07T21:00:00.000Z');
    expect(new Date(bounds.postEnd).toISOString()).toBe('2026-12-08T01:00:00.000Z');

    // Early close (Dec 24, 2026: 1:00 p.m. ET = 18:00Z)
    const halfDay = getIntradaySessionBounds('2026-12-24');
    expect(new Date(halfDay.regularEnd).toISOString()).toBe('2026-12-24T18:00:00.000Z');
  });
});

test.describe('overnight bar helpers', () => {
  test('floorToMinuteIso floors seconds and ms', () => {
    expect(floorToMinuteIso(new Date('2026-12-22T02:04:47.891Z'))).toBe('2026-12-22T02:04:00.000Z');
  });

  test('bucketToFiveMinuteBars keeps last close per 5m bucket stamped at bucket start', () => {
    const out = bucketToFiveMinuteBars([
      { date: '2026-12-22T02:00:00.000Z', close: 100.1 },
      { date: '2026-12-22T02:01:00.000Z', close: 100.2 },
      { date: '2026-12-22T02:04:00.000Z', close: 100.5 },
      { date: '2026-12-22T02:05:00.000Z', close: 101.0 },
      { date: '2026-12-22T02:09:00.000Z', close: 101.25 },
    ]);
    expect(out).toEqual([
      { date: '2026-12-22T02:00:00.000Z', close: 100.5 },
      { date: '2026-12-22T02:05:00.000Z', close: 101.25 },
    ]);
  });

  test('mergeOvernightAndIntradayBars prepends only bars strictly before preStart and drops stale intraday bars', () => {
    const preStartMs = Date.parse('2026-12-22T09:00:00.000Z');
    const merged = mergeOvernightAndIntradayBars(
      [
        { date: '2026-12-22T02:00:00.000Z', close: 100 },
        { date: '2026-12-22T08:59:00.000Z', close: 101 },
        { date: '2026-12-22T09:00:00.000Z', close: 999 }, // should be dropped (>= preStart)
      ],
      [
        { date: '2026-12-21T20:00:00.000Z', close: 888 }, // stale prior-day bar (< preStart) dropped
        { date: '2026-12-22T09:00:00.000Z', close: 102 },
        { date: '2026-12-22T09:05:00.000Z', close: 103 },
      ],
      preStartMs,
    );
    expect(merged).toEqual([
      { date: '2026-12-22T02:00:00.000Z', close: 100 },
      { date: '2026-12-22T08:59:00.000Z', close: 101 },
      { date: '2026-12-22T09:00:00.000Z', close: 102 },
      { date: '2026-12-22T09:05:00.000Z', close: 103 },
    ]);
  });

  test('stitchTickerOvernightChart swaps instead of concatenating backwards when Yahoo rolled session ahead of bars', () => {
    // Tue Dec 22 4:01am ET: Yahoo rolled session.start to Tue 9:30am ET,
    // while chart.points still has Mon Dec 21 bars (< Tue 4am preStart).
    const session = {
      overnightStart: new Date('2026-12-22T02:00:00.000Z'), // Mon 9pm ET
      preStart: new Date('2026-12-22T09:00:00.000Z'),       // Tue 4am ET
      regularStart: new Date('2026-12-22T14:30:00.000Z'),   // Tue 9:30am ET
      regularEnd: new Date('2026-12-22T21:00:00.000Z'),     // Tue 4pm ET
      postEnd: new Date('2026-12-23T01:00:00.000Z'),        // Tue 8pm ET
    };
    const chart = {
      points: [
        { date: '2026-12-21T14:30:00.000Z', close: 98 },
        { date: '2026-12-21T21:00:00.000Z', close: 100 },
      ],
      previousClose: 97,
      regularMarketPrice: 100,
      session: {
        preStart: '2026-12-22T09:00:00.000Z',
        start: '2026-12-22T14:30:00.000Z',
        end: '2026-12-22T21:00:00.000Z',
        postEnd: '2026-12-23T01:00:00.000Z',
      },
    };
    const overnightRaw = [
      { date: '2026-12-22T02:00:00.000Z', close: 101 },
      { date: '2026-12-22T08:55:00.000Z', close: 102 },
    ];

    const out = stitchTickerOvernightChart(chart, overnightRaw, session, false);
    expect(out.points).toEqual([
      { date: '2026-12-22T02:00:00.000Z', close: 101 },
      { date: '2026-12-22T08:55:00.000Z', close: 102 },
    ]);
    expect(out.previousClose).toBe(100);
    expect(out.session?.overnightStart).toBe('2026-12-22T02:00:00.000Z');
  });

  test('rollOvernightPreviousClose preserves overnight price_cache fallbacks and 24/7 crypto', () => {
    const overnightStartMs = Date.parse('2026-12-08T02:00:00.000Z'); // Mon 9pm ET
    const priceMap = new Map([
      // Fresh Yahoo v8 equity quote from Mon 4pm close: should roll
      ['AAPL', { currentPrice: 200, previousClose: 195, changePercent: 2.56 }],
      // Stale fallback loaded from price_cache written at 9:05pm ET (already overnight): MUST NOT roll
      ['NVDA', { currentPrice: 155, previousClose: 150, changePercent: 3.33 }],
      // Stale fallback loaded from price_cache written at 8:00pm ET (pre-overnight): should roll
      ['MSFT', { currentPrice: 400, previousClose: 390, changePercent: 2.56 }],
      // 24/7 crypto with live regularMarketTime: MUST NOT roll
      ['BTC-USD', { currentPrice: 95000, previousClose: 92000, changePercent: 3.26 }],
      // 24/7 crypto on Yahoo v8 miss (stale fallback): MUST NOT roll
      ['ETH-USD', { currentPrice: 3500, previousClose: 3400, changePercent: 2.94 }],
    ]);
    const quoteTimes = new Map<string, number | null>([
      ['AAPL', Date.parse('2026-12-07T21:00:00.000Z')],
      ['BTC-USD', Date.parse('2026-12-08T02:10:00.000Z')],
    ]);
    const staleTickers = new Set(['NVDA', 'MSFT', 'ETH-USD']);
    const cachedUpdatedAt = new Map([
      ['NVDA', Date.parse('2026-12-08T02:05:00.000Z')], // 9:05pm ET (tonight)
      ['MSFT', Date.parse('2026-12-08T01:00:00.000Z')], // 8:00pm ET (before overnight)
      ['ETH-USD', Date.parse('2026-12-08T01:00:00.000Z')],
    ]);
    const instrumentTypes = new Map([
      ['AAPL', 'Common Stock'],
      ['NVDA', 'Common Stock'],
      ['MSFT', 'Common Stock'],
      ['BTC-USD', 'Crypto'],
      ['ETH-USD', 'Crypto'],
    ]);

    const priorCloses = rollOvernightPreviousClose(
      priceMap,
      quoteTimes,
      overnightStartMs,
      staleTickers,
      cachedUpdatedAt,
      instrumentTypes,
    );

    expect(priceMap.get('AAPL')).toEqual({ currentPrice: 200, previousClose: 200, changePercent: 0 });
    expect(priceMap.get('NVDA')).toEqual({ currentPrice: 155, previousClose: 150, changePercent: 3.33 });
    expect(priceMap.get('MSFT')).toEqual({ currentPrice: 400, previousClose: 400, changePercent: 0 });
    expect(priceMap.get('BTC-USD')).toEqual({ currentPrice: 95000, previousClose: 92000, changePercent: 3.26 });
    expect(priceMap.get('ETH-USD')).toEqual({ currentPrice: 3500, previousClose: 3400, changePercent: 2.94 });

    // Unrolled prior-session closes are returned only for rolled tickers (for "At Close" during overnight).
    expect(priorCloses.get('AAPL')).toBe(195);
    expect(priorCloses.get('MSFT')).toBe(390);
    expect(priorCloses.has('NVDA')).toBe(false);
    expect(priorCloses.has('BTC-USD')).toBe(false);
    expect(priorCloses.has('ETH-USD')).toBe(false);
  });
});
