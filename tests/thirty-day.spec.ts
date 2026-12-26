import { test, expect } from '@playwright/test';
import {
  collectRemovedWindowTickers,
  computeActual30DHistory,
  computeThirtyDayMetrics,
  computeOneWeekMetrics,
  getThirtyDayCutoffDate,
  needsHistoricalRefresh,
  type ComputeActual30DInput,
} from '../api/_lib/thirty-day';
import {
  computeLiveCumReturn,
  computeThirtyDayMetrics as clientComputeThirtyDayMetrics,
} from '../src/utils/thirtyDay';
import { createETDate, getRegularCloseTime } from '../api/_lib/cache';
import type {
  DailyValueHolding,
  DbHolding,
  DbHoldingsHistory,
  DbPortfolioDailyValue,
  SnapshotHolding,
} from '../api/_lib/db';
import type { ClosedTodayLine, DayEdits, TradeWindow } from '../api/_lib/day-flows';

// Pure logic tests for actual-history, flow-adjusted 30D performance —
// no browser or DB required. Run with: npx playwright test thirty-day

function tradeWindowFor(tradingDate: string): TradeWindow {
  const open = createETDate(tradingDate, 9, 30).getTime();
  return {
    start: open,
    regularOpen: open,
    regularClose: getRegularCloseTime(tradingDate).getTime(),
  };
}

function dvHolding(
  ticker: string,
  shares: number,
  price: number,
  isStatic = false,
): DailyValueHolding {
  return {
    ticker,
    name: ticker,
    shares: isStatic ? 1 : shares,
    value: isStatic ? price : shares * price,
    isStatic,
    instrumentType: isStatic ? 'Cash' : 'Common Stock',
  };
}

function dailyRow(
  date: string,
  holdings: DailyValueHolding[],
  source: DbPortfolioDailyValue['source'] = 'recorded',
): DbPortfolioDailyValue {
  return {
    portfolio_id: 'test',
    date,
    total_value: holdings.reduce((s, h) => s + h.value, 0),
    holdings,
    source,
  };
}

function dbHolding(
  ticker: string,
  shares: number,
  isStatic = false,
  staticValue: number | null = null,
): DbHolding {
  return {
    portfolio_id: 'test',
    ticker,
    name: ticker,
    shares: isStatic ? 1 : shares,
    is_static: isStatic,
    static_value: isStatic ? (staticValue ?? shares) : null,
    instrument_type: isStatic ? 'Cash' : 'Common Stock',
    cost_basis: null,
  };
}

function snapHolding(
  ticker: string,
  shares: number,
  price: number,
  opts: Partial<SnapshotHolding> = {},
): SnapshotHolding {
  const isStatic = opts.isStatic ?? false;
  return {
    ticker,
    name: ticker,
    shares: isStatic ? 1 : shares,
    currentPrice: price,
    previousClose: price,
    value: isStatic ? price : shares * price,
    allocation: 100,
    dayChange: 0,
    dayChangePercent: 0,
    isStatic,
    instrumentType: isStatic ? 'Cash' : 'Common Stock',
    costBasis: null,
    profitLoss: null,
    profitLossPercent: null,
    revenue: null,
    earnings: null,
    peRatio: null,
    forwardPE: null,
    forwardPENext: null,
    forwardPENext2: null,
    forwardEPSDate: null,
    forwardEPSNextDate: null,
    forwardEPSNext2Date: null,
    pctTo52WeekHigh: null,
    week52High: null,
    operatingMargin: null,
    revenueGrowth3Y: null,
    epsGrowth3Y: null,
    marketCap: null,
    regularMarketPrice: price,
    ...opts,
  };
}

function editRow(
  ticker: string,
  recordedAt: string,
  opts: {
    change_type: 'added' | 'updated' | 'removed';
    shares?: number;
    prev_shares?: number | null;
    is_static?: boolean;
    static_value?: number | null;
    prev_static_value?: number | null;
    price_override?: number | null;
  },
): DbHoldingsHistory {
  return {
    id: `${ticker}-${recordedAt}`,
    portfolio_id: 'test',
    ticker,
    name: ticker,
    shares: opts.shares ?? 0,
    prev_shares: opts.prev_shares ?? null,
    is_static: opts.is_static ?? false,
    static_value: opts.static_value ?? null,
    prev_static_value: opts.prev_static_value ?? null,
    instrument_type: opts.is_static ? 'Cash' : 'Common Stock',
    change_type: opts.change_type,
    recorded_at: recordedAt,
    price_override: opts.price_override ?? null,
    note: null,
  };
}

function makeInput(overrides: Partial<ComputeActual30DInput>): ComputeActual30DInput {
  const tradingDate = overrides.tradingDate ?? '2026-11-30';
  return {
    dailyValues: [],
    recentEdits: [],
    tradingDate,
    tradeWindow: tradeWindowFor(tradingDate),
    dbHoldings: [],
    snapshotHoldings: [],
    dayEdits: new Map(),
    closedToday: [],
    currentTotalValue: 0,
    currentPrices: new Map(),
    historicalPrices: new Map(),
    ...overrides,
  };
}

test.describe('Actual-history flow-adjusted 30D performance', () => {
  test('unchanged holdings match portfolio_daily_values to the penny', () => {
    const dailyValues = [
      dailyRow('2026-11-02', [dvHolding('AAA', 100, 100)]), // $10,000
      dailyRow('2026-11-16', [dvHolding('AAA', 100, 108)]), // $10,800
      dailyRow('2026-11-27', [dvHolding('AAA', 100, 110)]), // $11,000
    ];

    const { points, holdingChanges } = computeActual30DHistory(
      makeInput({
        dailyValues,
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('AAA', 100)],
        snapshotHoldings: [snapHolding('AAA', 100, 115, { previousClose: 110 })],
        currentTotalValue: 11500,
        currentPrices: new Map([['AAA', { currentPrice: 115, previousClose: 110 }]]),
      }),
    );

    expect(points.map((p) => p.date)).toEqual([
      '2026-11-02',
      '2026-11-16',
      '2026-11-27',
      '2026-11-30',
    ]);
    expect(points.map((p) => p.value)).toEqual([10000, 10800, 11000, 11500]);
    expect(holdingChanges.get('AAA')).toBeCloseTo(1500, 6);

    const ext = computeThirtyDayMetrics(points, 11500);
    expect(ext.change).toBeCloseTo(1500, 6);
    expect(ext.changePercent).toBeCloseTo(15, 6);
    expect(ext.windowStart).toBe('2026-11-02');

    // Regular-hours basis (e.g. At Close toggle at $11,200)
    const reg = computeThirtyDayMetrics(points, 11200);
    expect(reg.change).toBeCloseTo(1200, 6);
    expect(reg.changePercent).toBeCloseTo(12, 6);
  });

  test('mid-month swap tracks Stock A before swap, Stock B after, and gives trade-aware per-holding $', () => {
    // Nov 02: 100 AAA @ $100 = $10,000
    // Nov 13: 100 AAA @ $120 = $12,000 (+20%)
    // Nov 16: Sold 100 AAA @ $120, bought 200 BBB @ $60 = $12,000
    // Nov 27: 200 BBB @ $66 = $13,200 (+10% on BBB)
    // Nov 30: 200 BBB @ $66 = $13,200 (flat today)
    // Expected: portfolio TWR +32% / +$3,200; BBB trade-aware 30D $ = +$1,200 (not full 30D move);
    // AAA + BBB = $2,000 + $1,200 = $3,200 exact reconciliation.
    const dailyValues = [
      dailyRow('2026-11-02', [dvHolding('AAA', 100, 100)]),
      dailyRow('2026-11-13', [dvHolding('AAA', 100, 120)]),
      dailyRow('2026-11-16', [dvHolding('BBB', 200, 60)]),
      dailyRow('2026-11-27', [dvHolding('BBB', 200, 66)]),
    ];
    const recentEdits = [
      editRow('AAA', createETDate('2026-11-16', 11, 0).toISOString(), {
        change_type: 'removed',
        shares: 0,
        prev_shares: 100,
      }),
      editRow('BBB', createETDate('2026-11-16', 11, 0).toISOString(), {
        change_type: 'added',
        shares: 200,
        prev_shares: 0,
      }),
    ];
    const historicalPrices = new Map<string, Map<string, number>>([
      ['AAA', new Map([['2026-11-02', 100], ['2026-11-13', 120], ['2026-11-16', 120]])],
      ['BBB', new Map([['2026-11-02', 50], ['2026-11-16', 60], ['2026-11-27', 66]])],
    ]);

    const removed = collectRemovedWindowTickers(dailyValues, '2026-11-30', [dbHolding('BBB', 200)]);
    expect(removed).toEqual(['AAA']);

    const { points, holdingChanges } = computeActual30DHistory(
      makeInput({
        dailyValues,
        recentEdits,
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('BBB', 200)],
        snapshotHoldings: [snapHolding('BBB', 200, 66)],
        currentTotalValue: 13200,
        currentPrices: new Map([['BBB', { currentPrice: 66, previousClose: 66 }]]),
        historicalPrices,
      }),
    );

    expect(points.map((p) => p.value)).toEqual([10000, 12000, 12000, 13200, 13200]);
    expect(points[2].netFlow).toBeCloseTo(0, 6);

    const metrics = computeThirtyDayMetrics(points, 13200);
    expect(metrics.change).toBeCloseTo(3200, 6);
    expect(metrics.changePercent).toBeCloseTo(32, 6);

    // Per-holding trade-aware 30D $: BBB only gets credit for +$1,200 earned
    // after Nov 16 purchase (even though BBB rose from $50 → $66 over 30 days).
    expect(holdingChanges.get('BBB')).toBeCloseTo(1200, 6);
    expect(holdingChanges.get('AAA')).toBeCloseTo(2000, 6);
  });

  test('mid-month deposit plots real balances, marks flow day, and excludes deposit from $ and TWR %', () => {
    // Nov 02: $100k (1000 AAA @ $100)
    // Nov 13: $110k (1000 AAA @ $110 → +10%)
    // Nov 16: Deposit +$100k after close (buy 1000 BBB @ $100) → $210k (market flat)
    // Nov 27: Both +10% → $231k
    // Nov 30: Flat → $231k
    // Expected: real balances plotted [100k, 110k, 210k, 231k, 231k];
    // market P&L = +$31k, TWR = +21%; AAA earned +$21k, BBB earned +$10k.
    const dailyValues = [
      dailyRow('2026-11-02', [dvHolding('AAA', 1000, 100)]),
      dailyRow('2026-11-13', [dvHolding('AAA', 1000, 110)]),
      dailyRow('2026-11-16', [dvHolding('AAA', 1000, 110), dvHolding('BBB', 1000, 100)]),
      dailyRow('2026-11-27', [dvHolding('AAA', 1000, 121), dvHolding('BBB', 1000, 110)]),
    ];
    const recentEdits = [
      editRow('BBB', createETDate('2026-11-16', 17, 0).toISOString(), {
        change_type: 'added',
        shares: 1000,
        prev_shares: 0,
      }),
    ];

    const { points, holdingChanges } = computeActual30DHistory(
      makeInput({
        dailyValues,
        recentEdits,
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('AAA', 1000), dbHolding('BBB', 1000)],
        snapshotHoldings: [snapHolding('AAA', 1000, 121), snapHolding('BBB', 1000, 110)],
        currentTotalValue: 231000,
        currentPrices: new Map([
          ['AAA', { currentPrice: 121, previousClose: 121 }],
          ['BBB', { currentPrice: 110, previousClose: 110 }],
        ]),
      }),
    );

    // Option B: plotted values are exact real balances from portfolio_daily_values.
    expect(points.map((p) => p.value)).toEqual([100000, 110000, 210000, 231000, 231000]);
    expect(points[2].netFlow).toBeCloseTo(100000, 6);
    expect(points[1].cumReturn).toBeCloseTo(0.1, 6);
    expect(points[2].cumReturn).toBeCloseTo(0.1, 6);
    expect(points[3].cumReturn).toBeCloseTo(0.21, 6);

    const metrics = computeThirtyDayMetrics(points, 231000);
    expect(metrics.change).toBeCloseTo(31000, 6);
    expect(metrics.changePercent).toBeCloseTo(21, 6);

    expect(holdingChanges.get('AAA')).toBeCloseTo(21000, 6);
    expect(holdingChanges.get('BBB')).toBeCloseTo(10000, 6);
  });

  test('stock split with delayed share-count fix (10→20 a day later) returns +4%, not -48%', () => {
    // Reproduces the exact review finding:
    // Day 1 (Nov 12): 10 shares @ $100 = $1,000 (Yahoo adj close: $50)
    // Day 2 (Nov 13): 2:1 split to $50; DB still has 10 shares → recorded $500 (Yahoo adj close: $50)
    // Day 3 (Nov 16): Owner fixes shares 10→20 (logged edit) after close; price $51 → $1,020 (Yahoo adj close: $51)
    // Day 4 (Nov 17): Price reaches $52 → 20 shares = $1,040
    // Expected: TWR = +4.00%, real balances plotted [1000, 500, 1020, 1040] (no fake $2,000!).
    const dailyValues = [
      dailyRow('2026-11-12', [dvHolding('AAA', 10, 100)]), // $1,000
      dailyRow('2026-11-13', [dvHolding('AAA', 10, 50)]),  // $500 (unfixed split day)
      dailyRow('2026-11-16', [dvHolding('AAA', 20, 51)]),  // $1,020 (fixed to 20 shares)
    ];
    const recentEdits = [
      editRow('AAA', createETDate('2026-11-16', 17, 0).toISOString(), {
        change_type: 'updated',
        shares: 20,
        prev_shares: 10,
      }),
    ];
    const historicalPrices = new Map<string, Map<string, number>>([
      ['AAA', new Map([
        ['2026-11-12', 50],
        ['2026-11-13', 50],
        ['2026-11-16', 51],
      ])],
    ]);

    const { points, holdingChanges } = computeActual30DHistory(
      makeInput({
        dailyValues,
        recentEdits,
        tradingDate: '2026-11-17',
        dbHoldings: [dbHolding('AAA', 20)],
        snapshotHoldings: [snapHolding('AAA', 20, 52, { previousClose: 51 })],
        currentTotalValue: 1040,
        currentPrices: new Map([['AAA', { currentPrice: 52, previousClose: 51 }]]),
        historicalPrices,
      }),
    );

    expect(points.map((p) => p.value)).toEqual([1000, 500, 1020, 1040]);
    // Split day and delayed share-fix day must NOT emit user cash-flow markers.
    expect(points[1].cashFlow).toBeCloseTo(0, 6);
    expect(points[2].cashFlow).toBeCloseTo(0, 6);
    const metrics = computeThirtyDayMetrics(points, 1040);
    expect(metrics.changePercent).toBeCloseTo(4, 5);
    expect(metrics.change).toBeGreaterThan(0);
    expect(holdingChanges.get('AAA')).toBeCloseTo(metrics.change!, 6);
  });

  test('real deposit on the same day as a delayed split fix keeps only the real deposit in cashFlow', () => {
    const dailyValues = [
      dailyRow('2026-11-12', [dvHolding('AAA', 10, 100), dvHolding('Cash', 1, 1000, true)]),
      dailyRow('2026-11-13', [dvHolding('AAA', 10, 50), dvHolding('Cash', 1, 1000, true)]),
      // Owner fixes AAA 10→20 (+$510 split fix) AND adds $5,000 cash.
      dailyRow('2026-11-16', [dvHolding('AAA', 20, 51), dvHolding('Cash', 1, 6000, true)]),
    ];
    const recentEdits = [
      editRow('AAA', createETDate('2026-11-16', 17, 0).toISOString(), {
        change_type: 'updated',
        shares: 20,
        prev_shares: 10,
      }),
      editRow('Cash', createETDate('2026-11-16', 17, 0).toISOString(), {
        change_type: 'updated',
        is_static: true,
        static_value: 6000,
        prev_static_value: 1000,
      }),
    ];
    const historicalPrices = new Map<string, Map<string, number>>([
      ['AAA', new Map([['2026-11-12', 50], ['2026-11-13', 50], ['2026-11-16', 51]])],
    ]);

    const { points } = computeActual30DHistory(
      makeInput({
        dailyValues,
        recentEdits,
        tradingDate: '2026-11-17',
        dbHoldings: [dbHolding('AAA', 20), dbHolding('Cash', 1, true, 6000)],
        snapshotHoldings: [
          snapHolding('AAA', 20, 52, { previousClose: 51 }),
          snapHolding('Cash', 1, 6000, { isStatic: true }),
        ],
        currentTotalValue: 7040,
        currentPrices: new Map([['AAA', { currentPrice: 52, previousClose: 51 }]]),
        historicalPrices,
      }),
    );

    expect(points[1].cashFlow).toBeCloseTo(0, 6);
    expect(points[2].cashFlow).toBeCloseTo(5000, 6);
  });

  test('stock split fixed on split day itself produces exact +4%, +$40, and zero netFlow', () => {
    const dailyValues = [
      dailyRow('2026-11-12', [dvHolding('AAA', 10, 100)]), // $1,000
      dailyRow('2026-11-13', [dvHolding('AAA', 20, 51)]),  // $1,020 (split + fixed same day)
    ];
    const recentEdits = [
      editRow('AAA', createETDate('2026-11-13', 11, 0).toISOString(), {
        change_type: 'updated',
        shares: 20,
        prev_shares: 10,
      }),
    ];
    const historicalPrices = new Map<string, Map<string, number>>([
      ['AAA', new Map([['2026-11-12', 50], ['2026-11-13', 51]])],
    ]);

    const { points, holdingChanges } = computeActual30DHistory(
      makeInput({
        dailyValues,
        recentEdits,
        tradingDate: '2026-11-16',
        dbHoldings: [dbHolding('AAA', 20)],
        snapshotHoldings: [snapHolding('AAA', 20, 52, { previousClose: 51 })],
        currentTotalValue: 1040,
        currentPrices: new Map([['AAA', { currentPrice: 52, previousClose: 51 }]]),
        historicalPrices,
      }),
    );

    expect(points[1].netFlow).toBeCloseTo(0, 6);
    const metrics = computeThirtyDayMetrics(points, 1040);
    expect(metrics.change).toBeCloseTo(40, 6);
    expect(metrics.changePercent).toBeCloseTo(4, 6);
    expect(holdingChanges.get('AAA')).toBeCloseTo(40, 6);
  });

  test('live stock split happening today (before owner fixes shares) does not show a -50% crash', () => {
    const dailyValues = [
      dailyRow('2026-11-27', [dvHolding('AAA', 10, 100)]), // $1,000 pre-split
    ];
    const historicalPrices = new Map<string, Map<string, number>>([
      ['AAA', new Map([['2026-11-27', 50]])], // self-healed split-adjusted close
    ]);

    // Today Nov 30: 2:1 split, price is $51 (+2%), DB still has 10 shares = $510
    const { points } = computeActual30DHistory(
      makeInput({
        dailyValues,
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('AAA', 10)],
        snapshotHoldings: [snapHolding('AAA', 10, 51, { previousClose: 50 })],
        currentTotalValue: 510,
        currentPrices: new Map([['AAA', { currentPrice: 51, previousClose: 50 }]]),
        historicalPrices,
      }),
    );

    const metrics = computeThirtyDayMetrics(points, 510);
    expect(metrics.changePercent).toBeCloseTo(2, 5);
    expect(metrics.change).toBeCloseTo(10, 5);
    expect(points[1].cashFlow).toBeCloseTo(0, 6);
  });

  test('multi-day gap with a large normal -20% drop is NOT mistaken for a stock split', () => {
    // Nov 25: 100 AAA @ $100 = $10,000 (Yahoo adj close also $100)
    // Nov 27 missed; Nov 30: AAA fell 20% to $80 (prevClose $80, current $80)
    const dailyValues = [
      dailyRow('2026-11-25', [dvHolding('AAA', 100, 100)]),
    ];
    const historicalPrices = new Map<string, Map<string, number>>([
      ['AAA', new Map([['2026-11-25', 100]])],
    ]);

    const { points } = computeActual30DHistory(
      makeInput({
        dailyValues,
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('AAA', 100)],
        snapshotHoldings: [snapHolding('AAA', 100, 80, { previousClose: 80 })],
        currentTotalValue: 8000,
        currentPrices: new Map([['AAA', { currentPrice: 80, previousClose: 80 }]]),
        historicalPrices,
      }),
    );

    const metrics = computeThirtyDayMetrics(points, 8000);
    expect(metrics.change).toBeCloseTo(-2000, 6);
    expect(metrics.changePercent).toBeCloseTo(-20, 6);
  });

  test('large mid-month withdrawal (>90% withdrawn) plots real balances and stays accurate', () => {
    const dailyValues = [
      dailyRow('2026-11-02', [dvHolding('AAA', 2000, 100)]), // $200,000
      dailyRow('2026-11-13', [dvHolding('AAA', 2000, 110)]), // $220,000 (+10%)
      dailyRow('2026-11-16', [dvHolding('AAA', 100, 110)]),  // $11,000 (-$209k withdrawal)
      dailyRow('2026-11-27', [dvHolding('AAA', 100, 121)]),  // $12,100 (+10%)
    ];
    const recentEdits = [
      editRow('AAA', createETDate('2026-11-16', 17, 0).toISOString(), {
        change_type: 'updated',
        shares: 100,
        prev_shares: 2000,
      }),
    ];

    const { points, holdingChanges } = computeActual30DHistory(
      makeInput({
        dailyValues,
        recentEdits,
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('AAA', 100)],
        snapshotHoldings: [snapHolding('AAA', 100, 121)],
        currentTotalValue: 12100,
        currentPrices: new Map([['AAA', { currentPrice: 121, previousClose: 121 }]]),
      }),
    );

    expect(points.map((p) => p.value)).toEqual([200000, 220000, 11000, 12100, 12100]);
    expect(points[2].netFlow).toBeCloseTo(-209000, 6);

    const metrics = computeThirtyDayMetrics(points, 12100);
    expect(metrics.change).toBeCloseTo(21100, 6);
    expect(metrics.changePercent).toBeCloseTo(21, 6);
    expect(holdingChanges.get('AAA')).toBeCloseTo(21100, 6);
  });

  test('static rename has zero flow and static revaluation is stripped as flow', () => {
    const dailyValues = [
      dailyRow('2026-11-02', [dvHolding('AAA', 100, 100), dvHolding('Cash Eqvt', 1, 5000, true)]),
      dailyRow('2026-11-16', [dvHolding('AAA', 100, 110), dvHolding('Cash', 1, 5000, true)]),
      dailyRow('2026-11-27', [dvHolding('AAA', 100, 110), dvHolding('Cash', 1, 15000, true)]),
    ];
    const recentEdits = [
      editRow('Cash', createETDate('2026-11-27', 17, 0).toISOString(), {
        change_type: 'updated',
        is_static: true,
        static_value: 15000,
        prev_static_value: 5000,
      }),
    ];

    const { points } = computeActual30DHistory(
      makeInput({
        dailyValues,
        recentEdits,
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('AAA', 100), dbHolding('Cash', 1, true, 15000)],
        snapshotHoldings: [
          snapHolding('AAA', 100, 110),
          snapHolding('Cash', 1, 15000, { isStatic: true }),
        ],
        currentTotalValue: 26000,
        currentPrices: new Map([['AAA', { currentPrice: 110, previousClose: 110 }]]),
      }),
    );

    expect(points[1].netFlow).toBeCloseTo(0, 6);
    expect(points[2].netFlow).toBeCloseTo(10000, 6);

    const metrics = computeThirtyDayMetrics(points, 26000);
    expect(metrics.change).toBeCloseTo(1000, 6);
    expect(metrics.changePercent).toBeCloseTo((1000 / 15000) * 100, 5);
  });

  test('unlogged backfilled stock split without historicalPrices still does not register as flow', () => {
    const dailyValues = [
      dailyRow('2026-11-13', [dvHolding('SPLIT', 10, 1000)]),
      dailyRow('2026-11-16', [dvHolding('SPLIT', 100, 102)]),
    ];

    const { points } = computeActual30DHistory(
      makeInput({
        dailyValues,
        tradingDate: '2026-11-17',
        dbHoldings: [dbHolding('SPLIT', 100)],
        snapshotHoldings: [snapHolding('SPLIT', 100, 105, { previousClose: 102 })],
        currentTotalValue: 10500,
        currentPrices: new Map([['SPLIT', { currentPrice: 105, previousClose: 102 }]]),
      }),
    );

    const metrics = computeThirtyDayMetrics(points, 10500);
    expect(metrics.change).toBeCloseTo(500, 6);
    expect(metrics.changePercent).toBeCloseTo(5, 6);
  });

  test('weekend deposit before Monday open gets weight 1.0 and earns Monday market return', () => {
    const dailyValues = [
      dailyRow('2026-11-27', [dvHolding('AAA', 100, 100)]),
    ];
    const recentEdits = [
      editRow('AAA', createETDate('2026-11-28', 12, 0).toISOString(), {
        change_type: 'updated',
        shares: 200,
        prev_shares: 100,
      }),
    ];

    const { points, holdingChanges } = computeActual30DHistory(
      makeInput({
        dailyValues,
        recentEdits,
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('AAA', 200)],
        snapshotHoldings: [snapHolding('AAA', 200, 110, { previousClose: 100 })],
        currentTotalValue: 22000,
        currentPrices: new Map([['AAA', { currentPrice: 110, previousClose: 100 }]]),
      }),
    );

    const metrics = computeThirtyDayMetrics(points, 22000);
    expect(metrics.change).toBeCloseTo(2000, 6);
    expect(metrics.changePercent).toBeCloseTo(10, 6);
    expect(holdingChanges.get('AAA')).toBeCloseTo(2000, 6);
  });

  test('same-day intraday edit integrates with dayEdits and closedToday', () => {
    const dailyValues = [
      dailyRow('2026-11-27', [dvHolding('AAA', 100, 100)]),
    ];
    const dayEdits = new Map<string, DayEdits>([
      ['t:AAA', {
        ticker: 'AAA',
        name: 'AAA',
        isStatic: false,
        base: 100,
        final: 0,
        removed: true,
        trades: [{ at: createETDate('2026-11-30', 12, 45).getTime(), deltaShares: -100, flow: -10500, weight: 0.5 }],
      }],
      ['t:BBB', {
        ticker: 'BBB',
        name: 'BBB',
        isStatic: false,
        base: 0,
        final: 200,
        removed: false,
        trades: [{ at: createETDate('2026-11-30', 12, 45).getTime(), deltaShares: 200, flow: 20000, weight: 0.5 }],
      }],
    ]);
    const closedToday: ClosedTodayLine[] = [{
      ticker: 'AAA',
      name: 'AAA',
      isStatic: false,
      baseShares: 100,
      previousClose: 100,
      dayBaseValue: 10000,
      dayFlow: -10500,
      dayFlowWeighted: -5250,
      dayChange: 500,
    }];

    const { points, holdingChanges } = computeActual30DHistory(
      makeInput({
        dailyValues,
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('BBB', 200)],
        snapshotHoldings: [snapHolding('BBB', 200, 102, {
          previousClose: 100,
          dayBaseValue: 0,
          dayFlow: 20000,
          dayFlowWeighted: 10000,
          dayChange: 400,
        })],
        dayEdits,
        closedToday,
        currentTotalValue: 20400,
        currentPrices: new Map([
          ['AAA', { currentPrice: 105, previousClose: 100 }],
          ['BBB', { currentPrice: 102, previousClose: 100 }],
        ]),
      }),
    );

    const metrics = computeThirtyDayMetrics(points, 20400);
    expect(metrics.change).toBeCloseTo(900, 6);
    expect(metrics.changePercent).toBeCloseTo((900 / 14750) * 100, 5);
    expect(holdingChanges.get('AAA')).toBeCloseTo(500, 6);
    expect(holdingChanges.get('BBB')).toBeCloseTo(400, 6);
  });

  test('late-night post-cron edit does not trigger premature flow before it lands in portfolio_daily_values', () => {
    const dailyValues = [
      dailyRow('2026-11-12', [dvHolding('AAA', 100, 100)]),
      dailyRow('2026-11-13', [dvHolding('AAA', 100, 105)]),
      dailyRow('2026-11-16', [dvHolding('AAA', 200, 105)]),
    ];
    const recentEdits = [
      editRow('AAA', createETDate('2026-11-13', 23, 55).toISOString(), {
        change_type: 'updated',
        shares: 200,
        prev_shares: 100,
      }),
    ];

    const { points } = computeActual30DHistory(
      makeInput({
        dailyValues,
        recentEdits,
        tradingDate: '2026-11-17',
        dbHoldings: [dbHolding('AAA', 200)],
        snapshotHoldings: [snapHolding('AAA', 200, 105)],
        currentTotalValue: 21000,
        currentPrices: new Map([['AAA', { currentPrice: 105, previousClose: 105 }]]),
      }),
    );

    expect(points[1].netFlow).toBe(0);
    expect(points[2].netFlow).toBeCloseTo(10500, 6);

    const metrics = computeThirtyDayMetrics(points, 21000);
    expect(metrics.change).toBeCloseTo(500, 6);
    expect(metrics.changePercent).toBeCloseTo(5, 6);
  });

  test('brand-new portfolio with no prior recorded day returns empty series and null metrics', () => {
    const { points, holdingChanges } = computeActual30DHistory(
      makeInput({
        dailyValues: [],
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('AAA', 100)],
        snapshotHoldings: [snapHolding('AAA', 100, 100)],
        currentTotalValue: 10000,
      }),
    );
    expect(points).toEqual([]);
    expect(holdingChanges.size).toBe(0);

    const metrics = computeThirtyDayMetrics(points, 10000);
    expect(metrics).toEqual({ change: null, changePercent: null, windowStart: null });
  });

  test('rows outside the 30-calendar-day window and rows on/after tradingDate are excluded', () => {
    const cutoff = getThirtyDayCutoffDate('2026-11-30');
    expect(cutoff).toBe('2026-10-31');

    const dailyValues = [
      dailyRow('2026-10-30', [dvHolding('AAA', 100, 50)]),
      dailyRow('2026-11-02', [dvHolding('AAA', 100, 100)]),
      dailyRow('2026-11-30', [dvHolding('AAA', 100, 111)]),
    ];

    const { points } = computeActual30DHistory(
      makeInput({
        dailyValues,
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('AAA', 100)],
        snapshotHoldings: [snapHolding('AAA', 100, 112, { previousClose: 100 })],
        currentTotalValue: 11200,
        currentPrices: new Map([['AAA', { currentPrice: 112, previousClose: 100 }]]),
      }),
    );

    expect(points.map((p) => p.date)).toEqual(['2026-11-02', '2026-11-30']);
    const metrics = computeThirtyDayMetrics(points, 11200);
    expect(metrics.windowStart).toBe('2026-11-02');
    expect(metrics.change).toBeCloseTo(1200, 6);
    expect(metrics.changePercent).toBeCloseTo(12, 6);
  });

  test('legacy snapshots without actualValue/cumReturn fall back cleanly', () => {
    const legacy = [
      { date: '2026-11-02', value: 10000 },
      { date: '2026-11-27', value: 10800 },
    ];
    const metrics = computeThirtyDayMetrics(legacy, 11000);
    expect(metrics.change).toBeCloseTo(1000, 6);
    expect(metrics.changePercent).toBeCloseTo(10, 6);
    expect(metrics.windowStart).toBe('2026-11-02');
  });

  test('negative-equity portfolio (liabilities > assets) never produces NaN or Infinity', () => {
    const dailyValues = [
      dailyRow('2026-11-02', [dvHolding('AAA', 100, 100), dvHolding('Mortgage', 1, -50000, true)]),
      dailyRow('2026-11-27', [dvHolding('AAA', 100, 110), dvHolding('Mortgage', 1, -50000, true)]),
    ];

    const { points } = computeActual30DHistory(
      makeInput({
        dailyValues,
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('AAA', 100), dbHolding('Mortgage', 1, true, -50000)],
        snapshotHoldings: [
          snapHolding('AAA', 100, 115, { previousClose: 110 }),
          snapHolding('Mortgage', 1, -50000, { isStatic: true }),
        ],
        currentTotalValue: -38500,
        currentPrices: new Map([['AAA', { currentPrice: 115, previousClose: 110 }]]),
      }),
    );

    expect(points.length).toBe(3);
    for (const p of points) {
      expect(Number.isFinite(p.value)).toBe(true);
    }
    const metrics = computeThirtyDayMetrics(points, -38500);
    expect(metrics.change).toBeCloseTo(1500, 6);
    expect(Number.isFinite(metrics.changePercent!)).toBe(true);
  });

  test('needsHistoricalRefresh ignores >5% intraday moves on today partial row, but refetches on previous-session split', () => {
    // Today is 2026-11-30; previous trading date is 2026-11-27.
    // TSLA already has today's partial close ($330, +10% intraday) in daily_prices,
    // while 2026-11-27 is cached at $300 matching quote.previousClose ($300) → NO refetch.
    const existingDates = new Map([
      ['TSLA', new Set(['2026-11-27', '2026-11-30'])],
      ['SPLIT', new Set(['2026-11-27', '2026-11-30'])],
    ]);
    const historicalPrices = new Map([
      ['TSLA', new Map([['2026-11-27', 300], ['2026-11-30', 330]])],
      ['SPLIT', new Map([['2026-11-27', 100], ['2026-11-30', 51]])],
    ]);
    const priceMap = new Map([
      ['TSLA', { previousClose: 300 }],
      ['SPLIT', { previousClose: 50 }],
    ]);

    expect(
      needsHistoricalRefresh('TSLA', '2026-11-27', '2026-11-29', existingDates, historicalPrices, priceMap),
    ).toBe(false);
    expect(
      needsHistoricalRefresh('SPLIT', '2026-11-27', '2026-11-29', existingDates, historicalPrices, priceMap),
    ).toBe(true);
  });

  test('server and client computeThirtyDayMetrics + computeLiveCumReturn stay in exact sync', () => {
    const { points } = computeActual30DHistory(
      makeInput({
        dailyValues: [
          dailyRow('2026-11-02', [dvHolding('AAA', 1000, 100)]),
          dailyRow('2026-11-16', [dvHolding('AAA', 1000, 110), dvHolding('BBB', 1000, 100)]),
          dailyRow('2026-11-27', [dvHolding('AAA', 1000, 121), dvHolding('BBB', 1000, 110)]),
        ],
        recentEdits: [
          editRow('BBB', createETDate('2026-11-16', 17, 0).toISOString(), {
            change_type: 'added',
            shares: 1000,
            prev_shares: 0,
          }),
        ],
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('AAA', 1000), dbHolding('BBB', 1000)],
        snapshotHoldings: [snapHolding('AAA', 1000, 125, { previousClose: 121 }), snapHolding('BBB', 1000, 112, { previousClose: 110 })],
        currentTotalValue: 237000,
        currentPrices: new Map([
          ['AAA', { currentPrice: 125, previousClose: 121 }],
          ['BBB', { currentPrice: 112, previousClose: 110 }],
        ]),
      }),
    );

    for (const val of [231000, 237000, 240000]) {
      const server = computeThirtyDayMetrics(points, val);
      const client = clientComputeThirtyDayMetrics(points, val);
      const liveCum = computeLiveCumReturn(points, val);
      expect(client.change).toBeCloseTo(server.change!, 9);
      expect(client.changePercent).toBeCloseTo(server.changePercent!, 9);
      expect(client.windowStart).toBe(server.windowStart);
      expect(liveCum! * 100).toBeCloseTo(server.changePercent!, 9);
    }
  });

  test('computeOneWeekMetrics and holdingChanges7d slice flow-adjusted trailing 7d cleanly', () => {
    // Anchor on 2026-11-20 (≤ 2026-11-30 - 7d = 2026-11-23). Earlier gains
    // (Nov 02 → Nov 20) are excluded; mid-week deposit on Nov 25 is stripped.
    const { points, holdingChanges, holdingChanges7d } = computeActual30DHistory(
      makeInput({
        dailyValues: [
          dailyRow('2026-11-02', [dvHolding('AAA', 100, 100)]), // $10,000
          dailyRow('2026-11-20', [dvHolding('AAA', 100, 120)]), // $12,000 (+20% before 1W)
          dailyRow('2026-11-25', [dvHolding('AAA', 100, 126), dvHolding('BBB', 100, 100)]), // +5% on AAA, +$10k BBB post-close
          dailyRow('2026-11-27', [dvHolding('AAA', 100, 126), dvHolding('BBB', 100, 105)]), // +$500 on BBB
        ],
        recentEdits: [
          editRow('BBB', createETDate('2026-11-25', 17, 0).toISOString(), {
            change_type: 'added',
            shares: 100,
            prev_shares: 0,
          }),
        ],
        tradingDate: '2026-11-30',
        dbHoldings: [dbHolding('AAA', 100), dbHolding('BBB', 100)],
        snapshotHoldings: [
          snapHolding('AAA', 100, 130, { previousClose: 126 }), // +$400 today
          snapHolding('BBB', 100, 105, { previousClose: 105 }), // $0 today
        ],
        currentTotalValue: 23500,
        currentPrices: new Map([
          ['AAA', { currentPrice: 130, previousClose: 126 }],
          ['BBB', { currentPrice: 105, previousClose: 105 }],
        ]),
      }),
    );

    const w1 = computeOneWeekMetrics(points, 23500);
    expect(w1.windowStart).toBe('2026-11-20');
    // Nov 20 ($12,000) → Nov 30 ($23,500) minus $10,000 deposit = +$1,500 P&L
    expect(w1.change).toBeCloseTo(1500, 6);
    // Step TWRs since Nov 20: (12600/12000) * (23100/22600) * (23500/23100) - 1
    const expectedTwr = ((12600 / 12000) * (23100 / 22600) * (23500 / 23100) - 1) * 100;
    expect(w1.changePercent).toBeCloseTo(expectedTwr, 6);
    // Per-holding 7d vs 30d gains: AAA made $2,000 before Nov 20 + $1,000 since; BBB made $500 since.
    expect(holdingChanges.get('AAA')).toBeCloseTo(3000, 6);
    expect(holdingChanges7d.get('AAA')).toBeCloseTo(1000, 6);
    expect(holdingChanges7d.get('BBB')).toBeCloseTo(500, 6);
  });
});
