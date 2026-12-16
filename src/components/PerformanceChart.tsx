import { useEffect, useMemo, useRef, useState } from 'react';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  ReferenceArea,
  ReferenceLine,
  usePlotArea,
} from 'recharts';
import type { HistoricalDataPoint } from '../types/portfolio';
import type { ChartView } from '../hooks/usePortfolioData';
import type { BenchmarkPoint, BenchmarkSeries } from '../hooks/useBenchmarkSeries';
import { BENCHMARK_COLORS } from '../lib/benchmarks';
import { formatChange, formatChartDate, formatChartTime, formatCurrency } from '../utils/formatters';
import { computeLiveCumReturn } from '../utils/thirtyDay';

interface PerformanceChartProps {
  data: HistoricalDataPoint[];
  isLoading?: boolean;
  chartView: ChartView;
  onViewChange: (view: ChartView) => void;
  currentValue?: number;
  // Benchmark overlay (the viewer's pick, BenchmarksContext): funds plotted by % move against
  // the portfolio — on 1D from its previous-close value, on 30D from the
  // window's first day.
  benchmarks?: BenchmarkSeries[];
  previousCloseValue?: number | null;
  // 52W only: the High reference line (the TWR high, in the series' restated
  // dollars — not necessarily the series max).
  highValue?: number | null;
}

interface ChartDataPoint {
  date: string;
  timestamp: number;
  formattedDate: string;
  value: number;
  // Material external cash flow on this day (deposit > 0, withdrawal < 0).
  // Undefined on normal trading days; drives chart dot markers + tooltip note.
  materialFlow?: number;
  // Raw net cash flow on this day (used to keep benchmark overlays aligned
  // when real balances step up/down on deposit/withdrawal days).
  netFlow?: number;
  // Exact cumulative Time-Weighted Return fraction from point[0] through this
  // point (0 on point[0]), kept live on the final point as currentValue ticks.
  cumReturn?: number;
  // Benchmark overlay: each fund's plotted dollar value on the chart axis
  // (for plotting only — never labelled in dollars) and its raw % move for
  // the tooltip.
  bench?: Record<string, number | undefined>;
  benchPct?: Record<string, number | undefined>;
}

// How long a fund's last bar is held past its stamp: one 5-minute bar on 1D;
// on 30D long enough to carry Friday's close through a holiday weekend to
// today's point (stamped at local midnight).
const BENCHMARK_HOLD_MS: Record<ChartView, number> = {
  '1D': 5 * 60 * 1000,
  '30D': 4 * 24 * 60 * 60 * 1000,
  '52W': 4 * 24 * 60 * 60 * 1000,
};

// The fund's close at time t, undefined before its first bar and more than
// BENCHMARK_HOLD_MS past its last. 1D interpolates between 5-minute bars (what the drawn
// line shows anyway); 30D steps, holding each close until the next session,
// because the portfolio's 30D series carries a point for every calendar day
// with weekends and holidays flat at the prior close.
function benchmarkCloseAt(points: BenchmarkPoint[], t: number, view: ChartView): number | undefined {
  if (points.length === 0 || t < points[0].t) return undefined;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (points[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  const a = points[lo];
  const b = points[lo + 1];
  if (!b) return t - a.t <= BENCHMARK_HOLD_MS[view] ? a.close : undefined;
  if (view !== '1D') return a.close;
  return a.close + ((b.close - a.close) * (t - a.t)) / (b.t - a.t);
}

const formatPct = (fraction: number) => {
  const pct = Number((fraction * 100).toFixed(2));
  return `${pct > 0 ? '+' : ''}${pct.toFixed(2)}%`;
};
const formatPctTick = (fraction: number) => {
  const pct = Number((fraction * 100).toFixed(2));
  return `${pct > 0 ? '+' : ''}${pct}%`;
};
const formatPts = (fraction: number) => {
  const pts = Number((fraction * 100).toFixed(2));
  return `${pts > 0 ? '+' : ''}${pts.toFixed(2)} pts`;
};

interface OverlayInfo {
  base: number; // the portfolio value every % is measured from
  series: { symbol: string; color: string }[];
}

interface EndLabel {
  symbol: string;
  color: string;
  timestamp: number;
  value: number;
}

// Direct labels at each fund line's last point — the overlay's only legend,
// so it costs no vertical space. Pixel positions come from the plot area and
// the chart's explicit domains (both axes are linear). Labels sit right of
// the point, flip left once it nears the plot's right edge (late session),
// and are nudged apart vertically when two ends land close together.
function BenchmarkEndLabels({ labels, xDomain, yDomain }: {
  labels: EndLabel[];
  xDomain: [number, number];
  yDomain: [number, number];
}) {
  const plot = usePlotArea();
  if (!plot || labels.length === 0) return null;
  const toX = (t: number) => plot.x + ((t - xDomain[0]) / (xDomain[1] - xDomain[0])) * plot.width;
  const toY = (v: number) => plot.y + ((yDomain[1] - v) / (yDomain[1] - yDomain[0])) * plot.height;
  const placed = labels
    .map((label) => ({ ...label, x: toX(label.timestamp), y: toY(label.value), textY: toY(label.value) }))
    .sort((a, b) => a.y - b.y);
  const MIN_GAP = 11;
  for (let i = 1; i < placed.length; i++) {
    const overlap = MIN_GAP - (placed[i].textY - placed[i - 1].textY);
    if (overlap > 0) {
      placed[i - 1].textY -= overlap / 2;
      placed[i].textY += overlap / 2;
    }
  }
  return (
    <g pointerEvents="none">
      {placed.map(({ symbol, color, x, y, textY }) => {
        const flip = x + 30 > plot.x + plot.width;
        return (
          <g key={symbol}>
            <circle cx={x} cy={y} r={2.5} fill={color} />
            <text
              x={flip ? x - 6 : x + 6}
              y={flip ? textY - 7 : textY}
              dy="0.35em"
              textAnchor={flip ? 'end' : 'start'}
              fill="#94a3b8"
              fontSize={10}
            >
              {symbol}
            </text>
          </g>
        );
      })}
    </g>
  );
}

interface CustomTooltipProps {
  active?: boolean;
  payload?: Array<{ value: number; payload: ChartDataPoint }>;
  label?: number;
  overlay?: OverlayInfo | null;
}

function CustomTooltip({ active, payload, overlay }: CustomTooltipProps) {
  if (!active || !payload || !payload.length) return null;

  const dataPoint = payload[0].payload;
  const flowNote = dataPoint.materialFlow !== undefined && (
    <p className="text-[11px] text-text-secondary mt-1 tabular-nums">
      {formatChange(dataPoint.materialFlow, true)}{' '}
      {dataPoint.materialFlow >= 0 ? 'added' : 'withdrawn'}
    </p>
  );

  if (overlay) {
    // Prefer exact TWR cumReturn when present (30D actual history) so deposits
    // or withdrawals never distort the tooltip % or benchmark spread.
    const ownPct =
      typeof dataPoint.cumReturn === 'number'
        ? dataPoint.cumReturn
        : dataPoint.value / overlay.base - 1;
    return (
      <div className="bg-card border border-border rounded-lg px-3 py-2 shadow-xl min-w-44">
        <p className="text-text-secondary text-xs mb-1">{dataPoint.formattedDate}</p>
        <div className="flex justify-between gap-4 text-sm text-text-primary font-semibold">
          <span>{formatCurrency(dataPoint.value)}</span>
          <span className="text-text-secondary font-normal text-xs self-center">{formatPct(ownPct)}</span>
        </div>
        {flowNote}
        {overlay.series.map(({ symbol, color }) => {
          const benchValue = dataPoint.bench?.[symbol];
          if (benchValue === undefined) return null;
          const benchPct =
            dataPoint.benchPct?.[symbol] ?? (benchValue / overlay.base - 1);
          const gap = ownPct - benchPct;
          return (
            <div key={symbol} className="flex justify-between gap-4 text-xs mt-1">
              <span className="inline-flex items-center gap-1.5 text-text-primary">
                <span className="w-2.5 h-0.5 rounded-full" style={{ background: color }} />
                {symbol} {formatPct(benchPct)}
              </span>
              <span className={gap < 0 ? 'text-negative' : 'text-positive'}>you {formatPts(gap)}</span>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="bg-card border border-border rounded-lg px-3 py-2 shadow-xl">
      <p className="text-text-secondary text-xs mb-1">{dataPoint.formattedDate}</p>
      <p className="text-sm text-text-primary font-semibold">
        {formatCurrency(payload[0].value)}
      </p>
      {flowNote}
    </div>
  );
}

export function PerformanceChart({ data, isLoading, chartView, onViewChange, currentValue, benchmarks, previousCloseValue, highValue }: PerformanceChartProps) {
  const [isMobile, setIsMobile] = useState(() => (
    typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches
  ));
  const tickFontSize = isMobile ? 10 : 11;

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const mediaQuery = window.matchMedia('(max-width: 640px)');
    const onChange = (event: MediaQueryListEvent) => setIsMobile(event.matches);

    mediaQuery.addEventListener('change', onChange);
    return () => mediaQuery.removeEventListener('change', onChange);
  }, []);

  // Swipe gesture kept as a secondary affordance on mobile. The primary
  // control is the "30-Day View" row in UserMenu (TimeframeContext), which
  // drives this chart, the TotalValue headline, and the landing list
  // together. The old in-chart dots and desktop top-right toggle have been
  // removed.
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const onTouchStart = (e: React.TouchEvent) => {
    touchStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  };

  const onTouchEnd = (e: React.TouchEvent) => {
    if (!touchStartRef.current) return;
    const deltaX = e.changedTouches[0].clientX - touchStartRef.current.x;
    const deltaY = e.changedTouches[0].clientY - touchStartRef.current.y;
    if (Math.abs(deltaX) > 50 && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
      onViewChange(deltaX < 0 ? '30D' : '1D');
    }
    touchStartRef.current = null;
  };

  const baseChartData = useMemo(() => {
    if (data.length === 0) return [];

    let points: ChartDataPoint[];

    const isFlowAdjusted30D =
      chartView !== '1D' && typeof data[data.length - 1]?.actualValue === 'number';

    if (chartView === '1D') {
      // Intraday: use all data points, format as time
      points = data.map((point): ChartDataPoint => ({
        date: point.date,
        timestamp: new Date(point.date).getTime(),
        formattedDate: formatChartTime(point.date),
        value: point.value,
      }));
    } else {
      // 30D: Flow-adjusted series are already windowed by the server (30 days,
      // or since portfolio creation for newer portfolios), so keep every point
      // to guarantee chart[0] matches the headline and benchmark anchor. Only
      // apply the client-clock 30-day filter to legacy snapshots.
      // 52W: the server already windowed the series.
      let sourceData = data;
      if (!isFlowAdjusted30D && chartView === '30D') {
        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - 30);
        const cutoffDateStr = `${cutoffDate.getFullYear()}-${String(cutoffDate.getMonth() + 1).padStart(2, '0')}-${String(cutoffDate.getDate()).padStart(2, '0')}`;
        sourceData = data.filter((point) => point.date >= cutoffDateStr);
      }

      points = sourceData.map((point, i): ChartDataPoint => {
        // Parse date as local date components (not UTC) to avoid timezone shift
        const [year, month, day] = point.date.split('-').map(Number);
        const timestamp = new Date(year, month - 1, day).getTime();
        const flow = typeof point.netFlow === 'number' ? point.netFlow : undefined;
        // User-initiated cash flow (omits split-induced drops/fixes so split
        // days aren't mislabelled as withdrawals/deposits).
        const userFlow = typeof point.cashFlow === 'number' ? point.cashFlow : flow;
        const prevVal = i > 0 ? Math.abs(sourceData[i - 1].value) : 0;
        // Mark days with a meaningful deposit/withdrawal (≥$100 and ≥0.5% of
        // prior balance) so rounding noise on pure stock swaps stays unmarked.
        const materialFlow =
          i > 0 && userFlow !== undefined && Math.abs(userFlow) >= Math.max(100, prevVal * 0.005)
            ? userFlow
            : undefined;
        return {
          date: point.date,
          timestamp,
          formattedDate: formatChartDate(point.date),
          value: point.value,
          ...(flow !== undefined && { netFlow: flow }),
          ...(materialFlow !== undefined && { materialFlow }),
          ...(typeof point.cumReturn === 'number' && { cumReturn: point.cumReturn }),
        };
      });
    }

    // For 30D view, keep the final point synced with live currentValue.
    // Flow-adjusted series already end on the active trading session (e.g.
    // Friday on weekends), so update that last point in place (including live
    // cumulative TWR) rather than appending a synthetic weekend point. Legacy
    // snapshots keep the old append-today behavior.
    if (currentValue !== undefined && Number.isFinite(currentValue) && points.length > 0 && chartView !== '1D') {
      const lastPoint = points[points.length - 1];
      if (isFlowAdjusted30D) {
        const liveCumReturn = computeLiveCumReturn(data, currentValue) ?? lastPoint.cumReturn;
        points[points.length - 1] = {
          ...lastPoint,
          value: currentValue,
          ...(liveCumReturn !== undefined && { cumReturn: liveCumReturn }),
        };
      } else {
        const today = new Date();
        const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
        if (lastPoint.date !== todayStr) {
          const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
          points.push({
            date: todayStr,
            timestamp: todayMidnight,
            formattedDate: formatChartDate(todayStr),
            value: currentValue,
          });
        } else {
          points[points.length - 1] = {
            ...lastPoint,
            value: currentValue,
          };
        }
      }
    }

    return points;
  }, [data, chartView, currentValue]);

  const hasMaterialFlows = chartView !== '1D' && baseChartData.some((p) => p.materialFlow !== undefined);
  const hasDeposits = hasMaterialFlows && baseChartData.some((p) => (p.materialFlow ?? 0) > 0);
  const hasWithdrawals = hasMaterialFlows && baseChartData.some((p) => (p.materialFlow ?? 0) < 0);
  // Any non-market balance step (including unfixed split drops) means the
  // benchmark line must simulate netFlow and the right-hand % axis can't share
  // a single linear scale with the dollar axis.
  const hasAnyStepFlow =
    hasMaterialFlows
    || (chartView !== '1D' && baseChartData.some((p, i) => {
      if (i === 0 || typeof p.netFlow !== 'number') return false;
      const prevVal = Math.abs(baseChartData[i - 1].value);
      return Math.abs(p.netFlow) >= Math.max(100, prevVal * 0.005);
    }));

  // 1D measures every move from the previous close; 30D rebases each benchmark
  // fund to its close on the window's first day (matching the 30D window start).
  // When deposits/withdrawals occurred on 30D, benchmarks simulate the same
  // cash flows onto the portfolio's real dollar scale so a deposit never makes
  // the portfolio line visually jump ahead of VOO/QQQ.
  const overlayBase = chartView === '1D' ? previousCloseValue ?? null : baseChartData[0]?.value ?? null;
  const overlayActive = !!benchmarks?.length && overlayBase != null && overlayBase > 0;
  // A single linear right-hand % axis only aligns with the left dollar axis
  // when there are no step jumps from deposits/withdrawals or splits.
  const showPctAxis = overlayActive && !hasAnyStepFlow;

  const chartData = useMemo(() => {
    if (!overlayActive || baseChartData.length === 0) return baseChartData;
    const funds = benchmarks!.map((series) => ({
      series,
      base: chartView === '1D'
        ? series.previousClose ?? undefined
        : benchmarkCloseAt(series.points, baseChartData[0].timestamp, chartView),
      simVal: overlayBase!,
      prevClose: chartView === '1D'
        ? series.previousClose ?? undefined
        : benchmarkCloseAt(series.points, baseChartData[0].timestamp, chartView),
    }));
    return baseChartData.map((point, idx) => {
      const bench: Record<string, number | undefined> = {};
      const benchPct: Record<string, number | undefined> = {};
      const flow = idx > 0 ? (point.netFlow ?? 0) : 0;
      for (const fund of funds) {
        const close = fund.base ? benchmarkCloseAt(fund.series.points, point.timestamp, chartView) : undefined;
        if (close === undefined || !fund.base) {
          bench[fund.series.symbol] = undefined;
          benchPct[fund.series.symbol] = undefined;
          continue;
        }
        benchPct[fund.series.symbol] = close / fund.base - 1;
        if (!hasAnyStepFlow) {
          bench[fund.series.symbol] = overlayBase! * (close / fund.base);
        } else if (idx === 0) {
          fund.simVal = overlayBase!;
          fund.prevClose = close;
          bench[fund.series.symbol] = fund.simVal;
        } else {
          const stepRet = fund.prevClose && fund.prevClose > 0 ? (close - fund.prevClose) / fund.prevClose : 0;
          const afterMove = fund.simVal * (1 + stepRet);
          if (flow >= 0 || afterMove + flow > 0) {
            fund.simVal = afterMove + flow;
          } else {
            // Withdrawal exceeds simulated fund balance: scale proportionally
            // to keep the benchmark curve positive.
            const preWithdrawalPortfolio = Math.max(point.value - flow, 1);
            fund.simVal = Math.max(afterMove * (Math.max(point.value, 0) / preWithdrawalPortfolio), 1);
          }
          fund.prevClose = close;
          bench[fund.series.symbol] = fund.simVal;
        }
      }
      return { ...point, bench, benchPct };
    });
  }, [baseChartData, chartView, overlayActive, overlayBase, benchmarks, hasAnyStepFlow]);

  // Colors follow the fund's slot in the viewer's pick (BenchmarksContext).
  const overlaySeries = overlayActive
    ? benchmarks!.map((series) => ({ symbol: series.symbol, color: BENCHMARK_COLORS[series.slot % BENCHMARK_COLORS.length] }))
    : [];

  // Show loading state
  if (isLoading) {
    return (
      <div className="bg-card rounded-2xl px-1 py-0 sm:p-6 border border-border" onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
        <div className="flex items-start h-48 md:h-72">
          <div className="relative flex-1 h-full min-w-0 flex items-center justify-center">
            <div className="flex flex-col items-center gap-3">
              <div className="w-8 h-8 border-2 border-accent border-t-transparent rounded-full animate-spin" />
              <span className="text-text-secondary text-sm">Loading chart data...</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (chartData.length === 0) {
    return (
      <div className="bg-card rounded-2xl px-1 py-0 sm:p-6 border border-border" onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
        <div className="flex items-start h-48 md:h-72">
          <div className="relative flex-1 h-full min-w-0 flex items-center justify-center text-text-secondary">
            No data available
          </div>
        </div>
      </div>
    );
  }

  // Calculate min/max for Y axis with some padding
  const values = chartData.map((d) => d.value);
  // 52W marks the high the headline measures from.
  const high52w = chartView === '52W' && highValue != null && Number.isFinite(highValue) ? highValue : null;
  if (high52w !== null) values.push(high52w);
  if (overlayActive) {
    values.push(overlayBase!);
    for (const point of chartData) {
      for (const { symbol } of overlaySeries) {
        const v = point.bench?.[symbol];
        if (v !== undefined) values.push(v);
      }
    }
  }
  const minValue = Math.min(...values);
  const maxValue = Math.max(...values);
  const range = maxValue - minValue;
  // 10% padding (6% on mobile, where every pixel of plot counts), or a small positive pad if flat
  const padding = range > 0 ? range * (isMobile ? 0.06 : 0.1) : Math.max(Math.abs(maxValue) * 0.05, 1);

  // Overlay: gridline ticks at round % moves from the overlay base, shared
  // by both axes — the left labels them in dollars, the right in %. One scale,
  // two labelings, so a fund line above yours always means it's up more.
  // Omitted on 30D charts with material cash flows where real dollar heights
  // include deposits/withdrawals.
  let overlayTicks: number[] | undefined;
  let overlayTickStep: number | undefined; // in dollars
  if (showPctAxis) {
    const prev = overlayBase!;
    const lowPct = ((minValue - padding) / prev - 1) * 100;
    const highPct = ((maxValue + padding) / prev - 1) * 100;
    // No 0.25 step: "+0.25%" would overflow the narrow mobile % axis.
    const step = [0.1, 0.2, 0.5, 1, 2, 5, 10].find((s) => (highPct - lowPct) / s <= 6) ?? 10;
    overlayTickStep = (prev * step) / 100;
    overlayTicks = [];
    for (let k = Math.ceil(lowPct / step); k <= Math.floor(highPct / step); k++) {
      overlayTicks.push(prev * (1 + (k * step) / 100));
    }
  }

  const endLabels: EndLabel[] = [];
  if (overlayActive) {
    for (const { symbol, color } of overlaySeries) {
      for (let i = chartData.length - 1; i >= 0; i--) {
        const value = chartData[i].bench?.[symbol];
        if (value !== undefined) {
          endLabels.push({ symbol, color, timestamp: chartData[i].timestamp, value });
          break;
        }
      }
    }
  }

  const getETOffsetIso = (date: Date): string => {
    const offsetPart = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      timeZoneName: 'shortOffset',
    })
      .formatToParts(date)
      .find((part) => part.type === 'timeZoneName')?.value ?? 'GMT-5';

    const match = offsetPart.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/);
    if (!match) return '-05:00';

    const sign = match[1];
    const hours = match[2].padStart(2, '0');
    const minutes = (match[3] ?? '00').padStart(2, '0');
    return `${sign}${hours}:${minutes}`;
  };

  const getIntradaySessionBoundaries = (
    dataDate: Date
  ): { preStart: number; regularStart: number; regularEnd: number; postEnd: number } => {
    const etDateParts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(dataDate);

    const year = etDateParts.find((part) => part.type === 'year')?.value ?? '1970';
    const month = etDateParts.find((part) => part.type === 'month')?.value ?? '01';
    const day = etDateParts.find((part) => part.type === 'day')?.value ?? '01';
    const baseDate = `${year}-${month}-${day}`;
    const etOffset = getETOffsetIso(new Date(`${baseDate}T12:00:00Z`));

    const preStart = new Date(`${baseDate}T04:00:00${etOffset}`).getTime();
    const regularStart = new Date(`${baseDate}T09:30:00${etOffset}`).getTime();
    const regularEnd = new Date(`${baseDate}T16:00:00${etOffset}`).getTime();
    const postEnd = new Date(`${baseDate}T20:00:00${etOffset}`).getTime();

    return { preStart, regularStart, regularEnd, postEnd };
  };

  const sessionBoundaries = chartView === '1D' && chartData.length > 0
    ? getIntradaySessionBoundaries(new Date(chartData[0].timestamp))
    : null;

  // 1D always spans the full extended day (4 a.m.–8 p.m. ET) for everyone,
  // with the pre/post stretches shaded; 30D spans exactly its data (explicit
  // so the end labels can map it).
  const xDomain: [number, number] = chartView === '1D' && sessionBoundaries
    ? [sessionBoundaries.preStart, sessionBoundaries.postEnd]
    : [chartData[0].timestamp, chartData[chartData.length - 1].timestamp];

  return (
    <div className="bg-card rounded-2xl px-1 py-0 sm:p-6 border border-border" onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
      <div className="flex items-start h-48 md:h-72">
        <div className="relative flex-1 h-full min-w-0 flex flex-col">
          <div className="flex-1 min-h-0">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart
                data={chartData}
                margin={{ top: isMobile ? 6 : 10, right: 0, left: 0, bottom: 0 }}
              >
                {chartView === '1D' && sessionBoundaries && (
                  <>
                    <ReferenceArea
                      x1={sessionBoundaries.preStart}
                      x2={sessionBoundaries.regularStart}
                      fill="#14b8a6"
                      fillOpacity={0.14}
                      ifOverflow="visible"
                    />
                    <ReferenceArea
                      x1={sessionBoundaries.regularStart}
                      x2={sessionBoundaries.regularEnd}
                      fill="#3b82f6"
                      fillOpacity={0.07}
                      ifOverflow="visible"
                    />
                    <ReferenceArea
                      x1={sessionBoundaries.regularEnd}
                      x2={sessionBoundaries.postEnd}
                      fill="#e11d48"
                      fillOpacity={0.14}
                      ifOverflow="visible"
                    />
                  </>
                )}
                <XAxis
                  dataKey="timestamp"
                  type="number"
                  scale="time"
                  domain={xDomain}
                  axisLine={false}
                  tickLine={false}
                  tickSize={0}
                  tickMargin={isMobile ? 4 : 8}
                  height={isMobile ? 20 : 30}
                  tick={{ fill: '#94a3b8', fontSize: tickFontSize }}
                  tickFormatter={(ts) => {
                    if (chartView === '1D') {
                      return formatChartTime(new Date(ts).toISOString());
                    }
                    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(ts));
                  }}
                  minTickGap={50}
                />
                <YAxis
                  domain={[minValue - padding, maxValue + padding]}
                  ticks={overlayTicks}
                  axisLine={false}
                  tickLine={false}
                  // No tick marks are drawn, so give their 6px back to the
                  // label. Mobile widths fit the widest label ("$24.12M",
                  // "+0.5%") at 10px with ~2px to spare — measured, so don't
                  // trim further without re-checking for clipping.
                  tickSize={0}
                  tickMargin={3}
                  tick={{ fill: '#94a3b8', fontSize: tickFontSize }}
                  tickFormatter={(value) => {
                    // Overlay ticks sit at fixed % steps, which on a smaller
                    // portfolio can be closer than the default precision
                    // ($1.6M at 0.5% = $8k → "$1.59M" twice) — add decimals
                    // until adjacent ticks differ.
                    const decimalsFor = (unit: number, base: number) => {
                      if (!overlayTickStep) return base;
                      const stepUnits = overlayTickStep / unit;
                      return Math.min(3, Math.max(base, stepUnits >= 1 ? 0 : Math.ceil(-Math.log10(stepUnits) - 1e-9)));
                    };
                    if (Math.abs(value) >= 1_000_000) {
                      return `$${(value / 1_000_000).toFixed(decimalsFor(1_000_000, 2))}M`;
                    }
                    if (Math.abs(value) >= 1_000) {
                      return `$${(value / 1_000).toFixed(decimalsFor(1_000, 1))}k`;
                    }
                    return `$${value.toFixed(decimalsFor(1, 0))}`;
                  }}
                  width={isMobile ? 48 : 58}
                />
                {showPctAxis && (
                  <YAxis
                    yAxisId="pct"
                    orientation="right"
                    domain={[minValue - padding, maxValue + padding]}
                    ticks={overlayTicks}
                    axisLine={false}
                    tickLine={false}
                    tickSize={0}
                    tickMargin={3}
                    tick={{ fill: '#94a3b8', fontSize: tickFontSize }}
                    tickFormatter={(value: number) => formatPctTick(value / overlayBase! - 1)}
                    width={isMobile ? 36 : 48}
                  />
                )}
                {showPctAxis && (
                  <ReferenceLine y={overlayBase!} stroke="#94a3b8" strokeOpacity={0.5} strokeDasharray="3 4" />
                )}
                {high52w !== null && (
                  <ReferenceLine
                    y={high52w}
                    stroke="#94a3b8"
                    strokeOpacity={0.6}
                    strokeDasharray="3 4"
                    label={{ value: 'High', position: 'insideTopLeft', fill: '#94a3b8', fontSize: tickFontSize }}
                  />
                )}
                <Tooltip content={<CustomTooltip overlay={overlayActive ? { base: overlayBase!, series: overlaySeries } : null} />} />
                {overlaySeries.map(({ symbol, color }) => (
                  <Line
                    key={symbol}
                    // Same domain as the dollar axis; bind to `pct` only when
                    // the right-hand % axis is mounted.
                    yAxisId={showPctAxis ? 'pct' : undefined}
                    type="monotone"
                    dataKey={(d: ChartDataPoint) => d.bench?.[symbol]}
                    stroke={color}
                    strokeWidth={1.5}
                    dot={false}
                    name={symbol}
                    isAnimationActive={false}
                  />
                ))}
                <Line
                  type="monotone"
                  dataKey="value"
                  stroke="#3b82f6"
                  strokeWidth={2}
                  dot={hasMaterialFlows ? (props: { cx?: number; cy?: number; payload?: ChartDataPoint; index?: number }) => {
                    const { cx, cy, payload, index } = props;
                    if (cx == null || cy == null || payload?.materialFlow === undefined) {
                      return <g key={`empty-${index ?? cx}`} />;
                    }
                    const color = payload.materialFlow >= 0 ? '#10b981' : '#f59e0b';
                    return (
                      <circle
                        key={`flow-${payload.date}`}
                        cx={cx}
                        cy={cy}
                        r={3.5}
                        fill="var(--color-card)"
                        stroke={color}
                        strokeWidth={2}
                      />
                    );
                  } : false}
                  name="Portfolio"
                />
                {overlayActive && (
                  <BenchmarkEndLabels
                    labels={endLabels}
                    xDomain={xDomain}
                    yDomain={[minValue - padding, maxValue + padding]}
                  />
                )}
              </LineChart>
            </ResponsiveContainer>
          </div>
          {chartView === '1D' && sessionBoundaries && (
            <div className="hidden md:flex items-center gap-2.5 pt-1 pl-1 text-[10px] text-text-secondary">
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-teal-400/90" />
                Pre
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-blue-500/80" />
                Regular
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-rose-500/90" />
                AH
              </span>
            </div>
          )}
          {hasMaterialFlows && (
            <div className="flex items-center gap-2.5 pt-1 pl-1 text-[10px] text-text-secondary">
              {hasDeposits && (
                <span className="inline-flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full border-2 border-emerald-500 bg-card" />
                  Deposit
                </span>
              )}
              {hasWithdrawals && (
                <span className="inline-flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full border-2 border-amber-500 bg-card" />
                  Withdrawal
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
