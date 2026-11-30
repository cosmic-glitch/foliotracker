import type { HistoricalDataPoint } from '../types/portfolio';

// Client-side mirror of api/_lib/thirty-day.ts computeThirtyDayMetrics (keep in
// sync; tests/thirty-day.spec.ts checks parity). Shared by usePortfolioData
// (headline $/%) and PerformanceChart (live final-point tooltip TWR).

export function computeLiveCumReturn(
  points: HistoricalDataPoint[] | undefined,
  currentValue: number,
): number | null {
  if (!points || points.length < 2 || !Number.isFinite(currentValue)) return null;
  const prev = points[points.length - 2];
  const last = points[points.length - 1];
  if (typeof prev.actualValue !== 'number' || typeof prev.cumReturn !== 'number') {
    return null;
  }
  const todayFlow = typeof last.netFlow === 'number' ? last.netFlow : 0;
  const todayWeighted = typeof last.flowWeighted === 'number' ? last.flowWeighted : todayFlow;
  const denom = prev.actualValue + todayWeighted;
  const todayReturn = denom > 0 ? (currentValue - prev.actualValue - todayFlow) / denom : 0;
  if (!Number.isFinite(todayReturn)) return null;
  const cum = (1 + prev.cumReturn) * Math.max(1 + todayReturn, 1e-4) - 1;
  return Number.isFinite(cum) ? cum : null;
}

export function computeThirtyDayMetrics(
  points: HistoricalDataPoint[] | undefined,
  currentValue: number,
): {
  change: number | null;
  changePercent: number | null;
  windowStart: string | null;
  windowEnd: string | null;
} {
  if (!points || points.length === 0 || !Number.isFinite(currentValue)) {
    return { change: null, changePercent: null, windowStart: null, windowEnd: null };
  }

  const first = points[0];
  const last = points[points.length - 1];
  const windowStart = first.date ?? null;
  const windowEnd = last.date ?? null;

  if (
    points.length >= 2
    && typeof first.actualValue === 'number'
    && typeof points[points.length - 2].actualValue === 'number'
    && typeof points[points.length - 2].cumReturn === 'number'
  ) {
    let totalFlows = 0;
    for (const p of points) {
      totalFlows += typeof p.netFlow === 'number' ? p.netFlow : 0;
    }

    const change = currentValue - first.actualValue - totalFlows;
    const cumReturn = computeLiveCumReturn(points, currentValue);

    return {
      change: Number.isFinite(change) ? change : null,
      changePercent: cumReturn != null ? cumReturn * 100 : null,
      windowStart,
      windowEnd,
    };
  }

  // Legacy snapshot fallback (pre-deploy snapshots without actualValue/cumReturn).
  const anchor = first.value;
  if (anchor == null || anchor <= 0) {
    return { change: null, changePercent: null, windowStart, windowEnd };
  }
  const change = currentValue - anchor;
  return { change, changePercent: (change / anchor) * 100, windowStart, windowEnd };
}
