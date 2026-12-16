import { test, expect } from '@playwright/test';
import { computeHigh52w, fromHigh52w } from '../api/_lib/high-52w';
import { computeHigh52w as clientComputeHigh52w, fromHigh52w as clientFromHigh52w } from '../src/utils/high52w';

// Pure logic + server/client parity for From 52W high — no browser or DB.
// Run with: npx playwright test high52w

const rows = [
  { date: '2026-03-02', total_value: 100 },
  { date: '2026-06-01', total_value: 150 },
  { date: '2026-09-01', total_value: Number.NaN },
  { date: '2026-12-15', total_value: 120 },
];

test('picks the best close and the first recorded day', () => {
  expect(computeHigh52w(rows)).toEqual({ value: 150, date: '2026-06-01', since: '2026-03-02' });
  expect(computeHigh52w([])).toBeNull();
});

test('measures raw value below the high', () => {
  const r = fromHigh52w(computeHigh52w(rows), 135);
  expect(r.change).toBe(-15);
  expect(r.changePercent).toBeCloseTo(-10, 10);
  expect(r.highDate).toBe('2026-06-01');
  expect(r.since).toBe('2026-03-02');
});

test('a fresh high reads 0% with no high date', () => {
  const r = fromHigh52w(computeHigh52w(rows), 160);
  expect(r).toEqual({ change: 0, changePercent: 0, highValue: 160, highDate: null, since: '2026-03-02' });
});

test('no usable history yields the empty result', () => {
  expect(fromHigh52w(null, 100).changePercent).toBeNull();
  expect(fromHigh52w({ value: 0, date: '2026-01-02', since: '2026-01-02' }, 100).change).toBeNull();
  expect(fromHigh52w(computeHigh52w(rows), Number.NaN).change).toBeNull();
});

test('client mirror matches the server', () => {
  for (const current of [90, 135, 150, 160]) {
    expect(clientFromHigh52w(clientComputeHigh52w(rows), current)).toEqual(fromHigh52w(computeHigh52w(rows), current));
  }
});
