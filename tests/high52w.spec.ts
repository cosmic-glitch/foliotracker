import { test, expect } from '@playwright/test';
import { computeHigh52wSeries, fromHigh52w } from '../api/_lib/high-52w';
import { fromHigh52w as clientFromHigh52w } from '../src/utils/high52w';
import type { DbPortfolioDailyValue, DbHoldingsHistory } from '../api/_lib/db';

// Pure logic + server/client parity for From 52W high — no browser or DB.
// Run with: npx playwright test high52w

// One VOO line; a $50k deposit lands on 2026-06-02 (logged edit, pre-open).
function row(date: string, shares: number, price: number): DbPortfolioDailyValue {
  return {
    portfolio_id: 'p',
    date,
    total_value: shares * price,
    source: 'recorded',
    holdings: [{ ticker: 'VOO', name: 'VOO', shares, value: shares * price, isStatic: false, instrumentType: 'ETF' }],
  };
}
const rows = [
  row('2026-06-01', 100, 500), // 50,000
  row('2026-06-02', 200, 500), // deposit of 100 sh @ 500 → 100,000, no market move
  row('2026-06-03', 200, 550), // +10% → 110,000 (the high)
  row('2026-06-04', 200, 495), // −10% → 99,000
];
const edits = [{
  id: 1, portfolio_id: 'p', ticker: 'VOO', change_type: 'updated', shares: 200, prev_shares: 100,
  is_static: false, static_value: null, prev_static_value: null, price_override: null, note: null,
  recorded_at: '2026-06-02T12:00:00Z',
}] as unknown as DbHoldingsHistory[];
const prices = new Map([['VOO', new Map([['2026-06-01', 500], ['2026-06-02', 500], ['2026-06-03', 550], ['2026-06-04', 495]])]]);

test('the deposit is not a gain and the high is the market high', () => {
  const s = computeHigh52wSeries(rows, edits, prices, '2026-06-05')!;
  expect(s.peakDate).toBe('2026-06-03');
  expect(s.peakIndex).toBeCloseTo(1.1, 10);
  expect(s.lastIndex).toBeCloseTo(0.99, 10);
  expect(s.since).toBe('2026-06-01');
  // Restated: June 1 carries the later $50k deposit.
  expect(s.points.map((p) => Math.round(p.value))).toEqual([100000, 100000, 110000, 99000]);
  const r = fromHigh52w(s, 0, 0);
  expect(r.change).toBeCloseTo(-11000, 6);
  expect(r.changePercent).toBeCloseTo(-10, 10);
  expect(r.highDate).toBe('2026-06-03');
});

test('a fresh high reads 0%; no state is empty', () => {
  const s = computeHigh52wSeries(rows, edits, prices, '2026-06-05')!;
  expect(fromHigh52w(s, 12000, 12.5)).toEqual({ change: 0, changePercent: 0, highDate: null, since: '2026-06-01' });
  expect(fromHigh52w(null, 0, 0).changePercent).toBeNull();
  expect(computeHigh52wSeries([], [], prices, '2026-06-05')).toBeNull();
});

test('rows on or after the trading date are left for the day change', () => {
  const s = computeHigh52wSeries(rows, edits, prices, '2026-06-04')!;
  expect(s.lastDate).toBe('2026-06-03');
});

test('client mirror matches the server', () => {
  const s = computeHigh52wSeries(rows, edits, prices, '2026-06-05')!;
  for (const [chg, pct] of [[0, 0], [-500, -0.5], [5000, 5.05], [20000, 20]]) {
    expect(clientFromHigh52w(s, chg, pct)).toEqual(fromHigh52w(s, chg, pct));
  }
});
