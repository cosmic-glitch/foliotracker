import { test, expect } from '@playwright/test';
import { computeAthState, fromAth, shouldBuildAthCache } from '../api/_lib/ath';
import type { DbPortfolioDailyValue, DbHoldingsHistory } from '../api/_lib/db';

// Pure logic for the landing page's From ATH — no browser or DB.
// Run with: npx playwright test ath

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
  const s = computeAthState(rows, edits, prices, '2026-06-05')!;
  expect(s.peakDate).toBe('2026-06-03');
  expect(s.peakIndex).toBeCloseTo(1.1, 10);
  expect(s.lastIndex).toBeCloseTo(0.99, 10);
  expect(s.peakValue).toBeCloseTo(110000, 6);
  expect(s.lastValue).toBe(99000);
  const r = fromAth(s, 0, 0);
  expect(r.change).toBeCloseTo(-11000, 6);
  expect(r.changePercent).toBeCloseTo(-10, 10);
});

test('a later deposit is restated into the peak value', () => {
  const later = [...rows, row('2026-06-05', 300, 495)]; // +100 sh @ 495, logged
  const laterEdits = [...edits, { ...edits[0], id: 2, shares: 300, prev_shares: 200, recorded_at: '2026-06-05T12:00:00Z' }] as DbHoldingsHistory[];
  const s = computeAthState(later, laterEdits, prices, '2026-06-08')!;
  expect(s.peakDate).toBe('2026-06-03');
  expect(s.peakValue).toBeCloseTo(110000 + 49500, 6);
  expect(fromAth(s, 0, 0).change).toBeCloseTo(-11000, 6);
});

test('a fresh high reads 0%; no state is empty', () => {
  const s = computeAthState(rows, edits, prices, '2026-06-05')!;
  expect(fromAth(s, 12000, 12.5)).toEqual({ change: 0, changePercent: 0 });
  expect(fromAth(null, 0, 0).changePercent).toBeNull();
  expect(computeAthState([], [], prices, '2026-06-05')).toBeNull();
});

test('rows on or after the trading date are left for the day change', () => {
  const s = computeAthState(rows, edits, prices, '2026-06-04')!;
  expect(s.lastValue).toBe(110000);
  expect(fromAth(s, -11000, -10).changePercent).toBeCloseTo(-10, 10);
});

test('shouldBuildAthCache retries post-midnight rebuild until finalized', () => {
  // 9pm ET (recording window open): builds once when cold, skips once warm.
  expect(shouldBuildAthCache({ force: false, isRecordingWindowOpen: true, hasCachedStates: false, isFinalizedCached: false })).toBe(true);
  expect(shouldBuildAthCache({ force: false, isRecordingWindowOpen: true, hasCachedStates: true, isFinalizedCached: false })).toBe(false);
  // 12:00am / 12:05am ET (recording window closed): rebuilds even though 9pm cache exists, until finalized.
  expect(shouldBuildAthCache({ force: false, isRecordingWindowOpen: false, hasCachedStates: true, isFinalizedCached: false })).toBe(true);
  // Once finalized: skips all subsequent ticks.
  expect(shouldBuildAthCache({ force: false, isRecordingWindowOpen: false, hasCachedStates: true, isFinalizedCached: true })).toBe(false);
  // Force always rebuilds.
  expect(shouldBuildAthCache({ force: true, isRecordingWindowOpen: false, hasCachedStates: true, isFinalizedCached: true })).toBe(true);
});
