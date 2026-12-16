import { useCallback, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PortfolioData, MarketStatus, BenchmarkData, HistoricalDataPoint, BenchmarkHistoryPoint, ClosedTodayLine } from '../types/portfolio';
import { isLiveMarketSession } from '../lib/market-hours';
import { useExtendedHours } from '../context/ExtendedHoursContext';
import { useTimeframe, type Timeframe } from '../context/TimeframeContext';
import { computeThirtyDayMetrics } from '../utils/thirtyDay';
import { computeHigh52w, fromHigh52w, EMPTY_FROM_HIGH_52W, HIGH_52W_LOOKBACK_DAYS } from '../utils/high52w';
import { fetchPortfolioHistory, portfolioHistoryKey } from './usePortfolioHistory';

export type ChartView = '1D' | '30D' | '52W';

// The hook keeps its `'1D' | '30D'` vocabulary (PerformanceChart and the rest
// of the file use it everywhere), but the global TimeframeContext speaks
// `'day' | '30d' | '52w'` (matching the UserMenu rows and the legacy storage
// key). Map at the boundary.
function timeframeToChartView(t: Timeframe): ChartView {
  return t === 'day' ? '1D' : t === '30d' ? '30D' : '52W';
}
function chartViewToTimeframe(c: ChartView): Timeframe {
  return c === '1D' ? 'day' : c === '30D' ? '30d' : '52w';
}

// ET-calendar 'YYYY-MM-DD', `daysBack` days before today — the same clock as
// the server's 52W cutoff, so landing and detail agree in any time zone.
function etDateKey(daysBack: number): string {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - daysBack);
  return d.toISOString().slice(0, 10);
}

// A ticker's own distance below its 52-week high at `price` (≤ 0; a price
// past a stale high reads 0).
function holdingFromHigh52w(h: { isStatic: boolean; shares: number; week52High: number | null }, price: number) {
  if (h.isStatic || h.week52High == null || h.week52High <= 0 || !(price > 0)) {
    return { high52wChange: null, high52wChangePercent: null };
  }
  const gap = Math.min(price - h.week52High, 0);
  return { high52wChange: h.shares * gap, high52wChangePercent: (gap / h.week52High) * 100 };
}

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

// Trade-aware day base of a holding (api/_lib/day-flows.ts holdingDayBase —
// keep in sync): lines without today's edits count as held since the previous
// close.
function holdingDayBase(h: {
  isStatic: boolean;
  shares: number;
  previousClose: number;
  value: number;
  dayBaseValue?: number;
  dayFlow?: number;
  dayFlowWeighted?: number;
}): { dayBaseValue: number; dayFlow: number; dayFlowWeighted: number } {
  return {
    dayBaseValue: h.dayBaseValue ?? (h.isStatic ? h.value : h.shares * h.previousClose),
    dayFlow: h.dayFlow ?? 0,
    dayFlowWeighted: h.dayFlowWeighted ?? 0,
  };
}

interface ApiHistoryResponse {
  data: HistoricalDataPoint[];
  regularData?: HistoricalDataPoint[];
  benchmark: BenchmarkHistoryPoint[];
  lastUpdated: string;
}

interface ApiPortfolioResponse {
  portfolioId: string;
  displayName: string | null;
  totalValue: number;
  totalDayChange: number;
  totalDayChangePercent: number;
  totalGain: number | null;
  totalGainPercent: number | null;
  holdings: Array<{
    ticker: string;
    name: string;
    shares: number;
    currentPrice: number;
    previousClose: number;
    value: number;
    allocation: number;
    dayChange: number;
    dayChangePercent: number;
    // Per-holding 30D fields are absent on snapshots written before pass 2
    // shipped — the transform below defaults to null in that case.
    thirtyDayChange?: number | null;
    thirtyDayChangePercent?: number | null;
    thirtyDayAnchorPrice?: number | null;
    isStatic: boolean;
    instrumentType: string;
    costBasis: number | null;
    profitLoss: number | null;
    profitLossPercent: number | null;
    revenue?: number | null;
    earnings?: number | null;
    peRatio?: number | null;
    forwardPE?: number | null;
    forwardPENext?: number | null;
    forwardPENext2?: number | null;
    forwardEPSDate?: string | null;
    forwardEPSNextDate?: string | null;
    forwardEPSNext2Date?: string | null;
    pctTo52WeekHigh?: number | null;
    week52High?: number | null;
    operatingMargin?: number | null;
    revenueGrowth3Y?: number | null;
    epsGrowth3Y?: number | null;
    marketCap?: number | null;
    regularMarketPrice?: number;
    dayBaseValue?: number;
    dayFlow?: number;
    dayFlowWeighted?: number;
  }>;
  // Absent on responses from before the trade-aware day change shipped.
  dayClosed?: ClosedTodayLine[];
  lastUpdated: string;
  marketStatus: MarketStatus;
  benchmark: BenchmarkData | null;
  staleTickers?: string[];
  viewMode?: 'full' | 'allocation_only';
  viewSource?: 'share_link' | 'restricted';
  changesHidden?: boolean;
  visibility?: 'public' | 'private' | 'selective';
}

interface PrivatePortfolioResponse {
  portfolioId: string;
  displayName: string | null;
  isPrivate: boolean;
  visibility: 'public' | 'private' | 'selective';
  requiresAuth: true;
}

// Query key factories for cache management
export const portfolioKeys = {
  all: ['portfolios'] as const,
  detail: (id: string) => ['portfolio', id] as const,
  history: (id: string) => ['portfolio', id, 'history'] as const,
  intraday: (id: string) => ['portfolio', id, 'intraday'] as const,
};

// Fetch functions with HTTP cache support
async function fetchPortfolioApi(
  portfolioId: string,
  token?: string | null,
  loggedInAs?: string | null,
  shareToken?: string | null
): Promise<ApiPortfolioResponse | PrivatePortfolioResponse | null> {
  const url = new URL(`${API_BASE_URL}/api/portfolio`, window.location.origin);
  url.searchParams.set('id', portfolioId);
  if (token) url.searchParams.set('token', token);
  if (loggedInAs) url.searchParams.set('logged_in_as', loggedInAs);
  if (shareToken) url.searchParams.set('share_token', shareToken);

  const response = await fetch(url.toString(), { cache: 'no-store' });
  if (response.status === 404) return null;
  if (response.status === 401) throw new Error('Invalid password');
  if (!response.ok) throw new Error('Failed to fetch portfolio');
  return response.json();
}

async function fetchHistoryApi(
  portfolioId: string,
  days: number,
  token?: string | null,
  loggedInAs?: string | null,
  shareToken?: string | null
): Promise<ApiHistoryResponse> {
  const url = new URL(`${API_BASE_URL}/api/history`, window.location.origin);
  url.searchParams.set('id', portfolioId);
  url.searchParams.set('days', days.toString());
  if (token) url.searchParams.set('token', token);
  if (loggedInAs) url.searchParams.set('logged_in_as', loggedInAs);
  if (shareToken) url.searchParams.set('share_token', shareToken);
  const response = await fetch(url.toString(), { cache: 'no-store' });
  if (response.status === 401) throw new Error('Invalid password');
  if (!response.ok) throw new Error('Failed to fetch history');
  return response.json();
}

async function fetchIntradayApi(
  portfolioId: string,
  token?: string | null,
  loggedInAs?: string | null,
  shareToken?: string | null
): Promise<ApiHistoryResponse> {
  const url = new URL(`${API_BASE_URL}/api/history`, window.location.origin);
  url.searchParams.set('id', portfolioId);
  url.searchParams.set('interval', '1m');
  if (token) url.searchParams.set('token', token);
  if (loggedInAs) url.searchParams.set('logged_in_as', loggedInAs);
  if (shareToken) url.searchParams.set('share_token', shareToken);
  const response = await fetch(url.toString(), { cache: 'no-store' });
  if (response.status === 401) throw new Error('Invalid password');
  if (!response.ok) throw new Error('Failed to fetch intraday data');
  return response.json();
}

const MAX_DAYS = 30; // Fetch 30 days of history

export function usePortfolioData(
  portfolioId: string,
  token?: string | null,
  loggedInAs?: string | null,
  shareToken?: string | null
) {
  const queryClient = useQueryClient();
  // Single source of truth for the 1D/30D pick lives in TimeframeContext
  // (toggled from UserMenu). Translate to the chart's '1D'/'30D' vocab and
  // expose setChartView so the chart's swipe gesture can still flip it.
  const { timeframe, setTimeframe } = useTimeframe();
  const chartView: ChartView = timeframeToChartView(timeframe);
  const setChartView = useCallback(
    (next: ChartView) => setTimeframe(chartViewToTimeframe(next)),
    [setTimeframe],
  );
  const { showExtendedHours } = useExtendedHours();

  // Portfolio query - needs frequent updates for live prices
  // Include token and loggedInAs in queryKey so it refetches when they change
  const portfolioQuery = useQuery({
    queryKey: [...portfolioKeys.detail(portfolioId), token ?? 'no-auth', loggedInAs ?? 'no-login', shareToken ?? 'no-share'],
    queryFn: () => fetchPortfolioApi(portfolioId, token, loggedInAs, shareToken),
    enabled: !!portfolioId,
    staleTime: 60 * 1000, // Fresh for 1 minute
    gcTime: 10 * 60 * 1000, // Keep in cache for 10 minutes
    // Smart auto-refresh: 1 min during live sessions, 30 min when closed
    refetchInterval: () => isLiveMarketSession() ? 60 * 1000 : 30 * 60 * 1000,
    refetchIntervalInBackground: true,
  });

  // The chart fetches start alongside the portfolio fetch, not after it:
  // waiting on its response put a full API round trip in front of the chart.
  // They stop once that response shows no chart will render (allocation-only,
  // private stub, not found, error). The server already returns empty chart
  // data to allocation-only viewers, so the early request leaks nothing.
  const skipChartFetch =
    portfolioQuery.isError ||
    portfolioQuery.data === null ||
    (!!portfolioQuery.data &&
      ('requiresAuth' in portfolioQuery.data || portfolioQuery.data.viewMode === 'allocation_only'));

  // History query (30D) - refetch when switching to this view
  // Include auth params in queryKey so it refetches when they change
  const historyQuery = useQuery({
    queryKey: [...portfolioKeys.history(portfolioId), token ?? 'no-auth', loggedInAs ?? 'no-login', shareToken ?? 'no-share'],
    queryFn: () => fetchHistoryApi(portfolioId, MAX_DAYS, token, loggedInAs, shareToken),
    enabled: !!portfolioId && !skipChartFetch && chartView === '30D',
    staleTime: 5 * 60 * 1000, // Fresh for 5 minutes
    gcTime: 10 * 60 * 1000, // Keep in cache for 10 minutes
    refetchOnMount: true,
    refetchOnWindowFocus: false,
    refetchInterval: false,
  });

  // Portfolio History rows (From 52W high) — the same query and cache as the
  // Portfolio History page; rows change once a day, so no polling.
  const dailyValuesQuery = useQuery({
    queryKey: portfolioHistoryKey(portfolioId, token, loggedInAs, shareToken),
    queryFn: () => fetchPortfolioHistory(portfolioId, token, loggedInAs, shareToken),
    enabled: !!portfolioId && !skipChartFetch && chartView === '52W',
    staleTime: 10 * 60 * 1000,
  });

  // The 52W window's raw daily closes, oldest first (whatever history exists
  // when the portfolio is younger than a year — no backfill).
  const high52wSeries = useMemo((): HistoricalDataPoint[] => {
    const days = dailyValuesQuery.data?.days;
    if (!days) return [];
    const cutoff = etDateKey(HIGH_52W_LOOKBACK_DAYS);
    return days
      .filter((d) => d.date >= cutoff && d.totalValue != null)
      .map((d) => ({ date: d.date, value: d.totalValue as number }));
  }, [dailyValuesQuery.data]);

  // Intraday query - always fetched when market is open (used as ground truth for total value)
  // Include auth params in queryKey so it refetches when they change
  const intradayQuery = useQuery({
    queryKey: [...portfolioKeys.intraday(portfolioId), token ?? 'no-auth', loggedInAs ?? 'no-login', shareToken ?? 'no-share'],
    queryFn: () => fetchIntradayApi(portfolioId, token, loggedInAs, shareToken),
    // Fetch when viewing 1D OR when market is in a live session (for accurate total value)
    enabled: !!portfolioId && !skipChartFetch && (chartView === '1D' || isLiveMarketSession()),
    staleTime: 0, // Always stale - fetch fresh
    gcTime: 5 * 60 * 1000, // Keep in cache for 5 minutes
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    // Auto-refresh every 1 minute during live market sessions
    refetchInterval: () => isLiveMarketSession() ? 60 * 1000 : false,
  });

  // Check if response is a private portfolio requiring auth
  const requiresAuth = useMemo(() => {
    if (!portfolioQuery.data) return false;
    return 'requiresAuth' in portfolioQuery.data && portfolioQuery.data.requiresAuth === true;
  }, [portfolioQuery.data]);

  // Get display name for private portfolios
  const privateDisplayName = useMemo(() => {
    if (!portfolioQuery.data) return null;
    if ('requiresAuth' in portfolioQuery.data) {
      return portfolioQuery.data.displayName;
    }
    return null;
  }, [portfolioQuery.data]);

  // Get the current chart data based on view
  const chartData = useMemo(() => {
    // 1D always plots the full extended day (PerformanceChart spans 4 a.m.–
    // 8 p.m.); the server's `regularData` slice is no longer used.
    if (chartView === '1D') return intradayQuery.data?.data || [];
    if (chartView === '52W') return high52wSeries;
    // 30D uses history data
    return historyQuery.data?.data || [];
  }, [chartView, intradayQuery.data, historyQuery.data, high52wSeries]);

  // Combine portfolio and chart data
  const data: PortfolioData | null = useMemo(() => {
    if (!portfolioQuery.data) return null;
    // If it's a private portfolio requiring auth, return null for data
    if ('requiresAuth' in portfolioQuery.data) return null;
    const p = portfolioQuery.data;
    const isAllocationOnly = p.viewMode === 'allocation_only';

    // During live sessions, use intraday as ground truth for consistency.
    // This ensures consistent total when switching between 1D/30D views
    const intradayData = intradayQuery.data?.data || [];
    let displayTotalValue = p.totalValue;
    let displayDayChange = p.totalDayChange;
    let displayDayChangePercent = p.totalDayChangePercent;
    const hasLiveMarketStatus =
      p.marketStatus === 'open' || p.marketStatus === 'pre-market' || p.marketStatus === 'after-hours';

    // Build holdings with potential regular-hours overrides
    let holdings = p.holdings.map(h => ({
      ...h,
      thirtyDayChange: h.thirtyDayChange ?? null,
      thirtyDayChangePercent: h.thirtyDayChangePercent ?? null,
      thirtyDayAnchorPrice: h.thirtyDayAnchorPrice ?? null,
      revenue: h.revenue ?? null,
      earnings: h.earnings ?? null,
      peRatio: h.peRatio ?? null,
      forwardPE: h.forwardPE ?? null,
      forwardPENext: h.forwardPENext ?? null,
      forwardPENext2: h.forwardPENext2 ?? null,
      forwardEPSDate: h.forwardEPSDate ?? null,
      forwardEPSNextDate: h.forwardEPSNextDate ?? null,
      forwardEPSNext2Date: h.forwardEPSNext2Date ?? null,
      pctTo52WeekHigh: h.pctTo52WeekHigh ?? null,
      week52High: h.week52High ?? null,
      operatingMargin: h.operatingMargin ?? null,
      revenueGrowth3Y: h.revenueGrowth3Y ?? null,
      epsGrowth3Y: h.epsGrowth3Y ?? null,
      marketCap: h.marketCap ?? null,
      regularMarketPrice: h.regularMarketPrice ?? h.currentPrice,
      extendedPrice: h.currentPrice,
    }));

    // Allocation-only share-link viewers: skip every client-side recompute.
    // The server already stripped $ values (so the regular-hours and intraday
    // overrides below would zero out everything) and indexed the chart series.
    if (isAllocationOnly) {
      return {
        portfolioId: p.portfolioId,
        displayName: p.displayName,
        totalValue: 0,
        totalDayChange: 0,
        totalDayChangePercent: p.totalDayChangePercent,
        previousCloseValue: 0,
        totalThirtyDayChange: null,
        totalThirtyDayChangePercent: null,
        thirtyDayWindowStart: null,
        thirtyDayWindowEnd: null,
        totalGain: null,
        totalGainPercent: p.totalGainPercent,
        holdings,
        historicalData: chartData,
        benchmarkHistory: historyQuery.data?.benchmark || [],
        lastUpdated: new Date(p.lastUpdated),
        marketStatus: p.marketStatus,
        benchmark: p.benchmark,
        staleTickers: p.staleTickers ?? [],
        viewMode: 'allocation_only',
        viewSource: p.viewSource ?? 'share_link',
      };
    }

    // Lines sold out today still count in the day change; their amounts don't
    // depend on the price basis. previousCloseValue (the 1D chart base) is
    // flow-adjusted the same way for both bases.
    const closed = p.dayClosed ?? [];
    let previousCloseValue = 0;
    for (const h of holdings) {
      const b = holdingDayBase(h);
      previousCloseValue += b.dayBaseValue + b.dayFlow;
    }
    for (const c of closed) previousCloseValue += c.dayBaseValue + c.dayFlow;

    if (!showExtendedHours) {
      // Use regular market prices for totals and holdings. Trade-aware like
      // the snapshot (api/_lib/day-flows.ts): value − dayBaseValue − dayFlow,
      // over Σ(dayBaseValue + dayFlowWeighted).
      let regularTotal = 0;
      let regularDayChange = 0;
      let regularDenominator = 0;
      for (const c of closed) {
        regularDayChange += c.dayChange;
        regularDenominator += c.dayBaseValue + c.dayFlowWeighted;
      }

      holdings = holdings.map(h => {
        const regPrice = h.regularMarketPrice;
        const b = holdingDayBase(h);
        regularDenominator += b.dayBaseValue + b.dayFlowWeighted;
        if (h.isStatic) {
          regularTotal += h.value;
          return h;
        }
        const value = h.shares * regPrice;
        const dayChange = value - b.dayBaseValue - b.dayFlow;
        // The ticker's own move; the $ figure above is trade-aware.
        const dayChangePercent = h.previousClose > 0 ? ((regPrice - h.previousClose) / h.previousClose) * 100 : 0;
        // Recompute 30D off the regular-hours close. The $ figure is trade-aware
        // (snapshot's extended-hours thirtyDayChange minus today's extended-vs-
        // regular price delta, which also stays exact for legacy snapshots); the
        // % figure is the ticker's own 30D price move from its anchor close.
        const anchor = h.thirtyDayAnchorPrice;
        const thirtyDayChange = h.thirtyDayChange != null
          ? h.thirtyDayChange - (h.value - value)
          : null;
        const thirtyDayChangePercent = anchor != null && anchor > 0
          ? ((regPrice - anchor) / anchor) * 100
          : null;
        regularTotal += value;
        regularDayChange += dayChange;
        return {
          ...h,
          currentPrice: regPrice,
          value,
          dayChange,
          dayChangePercent,
          thirtyDayChange,
          thirtyDayChangePercent,
          allocation: 0, // will be recomputed below
          profitLoss: h.costBasis !== null ? value - h.costBasis : null,
          profitLossPercent: h.costBasis !== null && h.costBasis > 0
            ? ((value - h.costBasis) / h.costBasis) * 100
            : null,
        };
      });

      // Recompute allocations
      for (const h of holdings) {
        h.allocation = regularTotal > 0 ? (h.value / regularTotal) * 100 : 0;
      }

      displayTotalValue = regularTotal;
      displayDayChange = regularDayChange;
      displayDayChangePercent = regularDenominator > 0
        ? (regularDayChange / regularDenominator) * 100
        : 0;
    } else {
      // Extended-hours view: the snapshot stores regular-hours allocations
      // (the stable baseline used by allocation-only viewers), so recompute
      // against the extended-hours totalValue here to keep the % in sync
      // with the extended-hours dollar values we're about to display.
      if (p.totalValue > 0) {
        holdings = holdings.map(h => ({
          ...h,
          allocation: (h.value / p.totalValue) * 100,
        }));
      }
      if (hasLiveMarketStatus && intradayData.length > 0) {
        displayTotalValue = intradayData[intradayData.length - 1].value;
      }
    }

    // 30D headline figures from the flow-adjusted actual-history series
    // (mirrors api/portfolios.ts). The history query is gated by
    // `chartView === '30D'`, so this is null in 1D mode and during the brief
    // load when the user first flips to 30D.
    const thirtyDay = computeThirtyDayMetrics(historyQuery.data?.data, displayTotalValue);
    const totalThirtyDayChange = thirtyDay.change;
    const totalThirtyDayChangePercent = thirtyDay.changePercent;

    // From 52W high, against the same displayed total (null until the daily
    // values load; the query only runs in the 52W view).
    const high52w = high52wSeries.length > 0
      ? fromHigh52w(computeHigh52w(high52wSeries.map((d) => ({ date: d.date, total_value: d.value }))), displayTotalValue)
      : EMPTY_FROM_HIGH_52W;
    holdings = holdings.map((h) => ({ ...h, ...holdingFromHigh52w(h, h.currentPrice) }));

    return {
      portfolioId: p.portfolioId,
      displayName: p.displayName,
      totalValue: displayTotalValue,
      totalDayChange: displayDayChange,
      totalDayChangePercent: displayDayChangePercent,
      previousCloseValue,
      totalThirtyDayChange,
      totalThirtyDayChangePercent,
      thirtyDayWindowStart: thirtyDay.windowStart,
      thirtyDayWindowEnd: thirtyDay.windowEnd,
      totalHigh52wChange: high52w.change,
      totalHigh52wChangePercent: high52w.changePercent,
      high52wDate: high52w.highDate,
      high52wSince: high52w.since,
      totalGain: p.totalGain,
      totalGainPercent: p.totalGainPercent,
      holdings,
      historicalData: chartData,
      benchmarkHistory: historyQuery.data?.benchmark || [],
      lastUpdated: new Date(p.lastUpdated),
      marketStatus: p.marketStatus,
      benchmark: p.benchmark,
      staleTickers: p.staleTickers ?? [],
      viewMode: p.viewMode ?? 'full',
      changesHidden: p.changesHidden ?? false,
      visibility: p.visibility,
    };
  }, [portfolioQuery.data, chartData, historyQuery.data?.data, historyQuery.data?.benchmark, intradayQuery.data, showExtendedHours, high52wSeries]);

  // Refresh only portfolio prices (not history - it rarely changes)
  const refresh = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: portfolioKeys.detail(portfolioId) });
  }, [queryClient, portfolioId]);

  // Explicit history refresh (for when user really wants fresh chart data)
  const refreshHistory = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: portfolioKeys.history(portfolioId) });
  }, [queryClient, portfolioId]);

  // Chart loading state depends on current view
  const isChartLoading = chartView === '1D'
    ? intradayQuery.isLoading
    : chartView === '52W'
    ? dailyValuesQuery.isLoading
    : historyQuery.isLoading;

  return {
    data,
    isLoading: portfolioQuery.isLoading,
    isHistoryLoading: isChartLoading,
    isRefreshing: portfolioQuery.isFetching && !portfolioQuery.isLoading,
    error: (
      historyQuery.error?.message === 'Invalid password' || intradayQuery.error?.message === 'Invalid password'
        ? 'Invalid password'
        : portfolioQuery.error?.message
    ) || (portfolioQuery.data === null ? 'Portfolio not found' : null),
    requiresAuth,
    privateDisplayName,
    chartView,
    setChartView,
    refresh,
    refreshHistory,
  };
}
