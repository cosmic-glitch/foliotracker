import { useQuery } from '@tanstack/react-query';
import type { MarketMover, MoverFundamentals } from '../components/MoversStrip';
import { getPollIntervalMs } from '../lib/market-hours';
import { getLoginAuthHeaders } from './useLoggedInPortfolio';

export interface PortfolioDriver {
  ticker: string;
  change: number;
}

export interface PortfolioTopDrivers {
  day: PortfolioDriver[];
  regularDay: PortfolioDriver[];
  oneWeek: PortfolioDriver[];
  regularOneWeek: PortfolioDriver[];
  thirtyDay: PortfolioDriver[];
  regularThirtyDay: PortfolioDriver[];
}

export interface LandingBenchmark {
  ticker: string;
  label: string;
  dayChangePercent: number | null;
  regularDayChangePercent: number | null;
  oneWeekChangePercent: number | null;
  regularOneWeekChangePercent: number | null;
  thirtyDayChangePercent: number | null;
  regularThirtyDayChangePercent: number | null;
  athChangePercent: number | null;
  regularAthChangePercent: number | null;
  updatedAt?: string;
}

export interface TickerCatalogEntry {
  ticker: string;
  name: string;
  instrumentType: string;
  price: number;
  previousClose: number;
  regularPrice: number;
  extendedPrice: number;
  fundamentals: MoverFundamentals;
  holders: Array<{ id: string; allocation: number }>;
}

// One row of the GET /api/portfolios response. Moved here from LandingPage so
// the compare page shares the fetcher, the ['portfolios', …] cache entry, and
// the access rule below — a second copy already white-screened Compare once
// (divergent cached shapes under one query key).
export interface Portfolio {
  id: string;
  display_name: string | null;
  created_at: string;
  totalValue: number | null;
  dayChange: number | null;
  dayChangePercent: number | null;
  regularTotalValue: number | null;
  regularDayChange: number | null;
  regularDayChangePercent: number | null;
  peakPotentialValue: number | null;
  // 30D change against the oldest stored history point (~30 trading days back).
  // null when no anchor exists (brand-new portfolio) or — for the
  // dollar-denominated pair — when the viewer is allocation-only restricted.
  thirtyDayChange: number | null;
  thirtyDayChangePercent: number | null;
  regularThirtyDayChange: number | null;
  regularThirtyDayChangePercent: number | null;
  thirtyDayWindowStart: string | null;
  // 1W (trailing 7 calendar days) flow-adjusted metrics sliced from
  // history_30d_json. Optional for pre-deploy caches.
  oneWeekChange?: number | null;
  oneWeekChangePercent?: number | null;
  regularOneWeekChange?: number | null;
  regularOneWeekChangePercent?: number | null;
  // From ATH (api/_lib/ath.ts): market P&L / TWR drawdown since the
  // all-time high, cash flows excluded, ≤ 0. Null while the server's daily
  // cache is cold. Optional: absent from responses cached before it shipped.
  athChange?: number | null;
  athChangePercent?: number | null;
  regularAthChange?: number | null;
  regularAthChangePercent?: number | null;
  // Top 3 tradeable $ P&L drivers per horizon — populated ONLY for the
  // signed-in owner's own portfolio row.
  topDrivers?: PortfolioTopDrivers;
  is_private: boolean;
  visibility: 'public' | 'private' | 'selective';
  // When TRUE, restricted viewers still receive day-change % (no $ total).
  // The LP row uses this to pick the "Allocation only" render instead of blur.
  allocation_public: boolean;
  // TRUE when today's 1D move can't be known yet — every market-priced holding
  // is a once-daily fund whose NAV hasn't repriced this session (see
  // isDayChangeUnknown in api/portfolios.ts). The row shows "—" for the day
  // move and is excluded from the "Top today" leader. Optional so older cached
  // payloads (undefined) degrade to "known". Only affects 1D, not 30D.
  dayChangeUnknown?: boolean;
  regularDayChangeUnknown?: boolean;
  lastUpdated?: string;
}

export interface PortfoliosResponse {
  portfolios: Portfolio[];
  count: number;
  maxPortfolios: number;
  canCreate: boolean;
  // Impact-weighted movers today; empty on quiet days. Two independently-ranked
  // lists, one per price basis — the strip shows `extended` or `regular`
  // depending on the effective Extended Hours state (see ExtendedHoursContext).
  movers?: {
    regular: MarketMover[];
    extended: MarketMover[];
    extendedBasis?: 'extended-only' | 'regular';
  };
  // Market benchmark pills (S&P 500, Nasdaq, KOSPI, Nikkei) shown in the Users header bar.
  benchmarks?: LandingBenchmark[];
  // Public metadata + group allocation % per held ticker across real portfolios.
  tickerCatalog?: Record<string, TickerCatalogEntry>;
  // Total view events recorded site-wide today (Pacific day).
  viewsToday?: number;
}

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

export async function fetchPortfolios(loggedInAs: string | null): Promise<PortfoliosResponse> {
  const url = new URL(`${API_BASE_URL}/api/portfolios`, window.location.origin);
  const response = await fetch(url.toString(), {
    cache: 'no-store',
    headers: loggedInAs ? getLoginAuthHeaders() : undefined,
  });
  if (!response.ok) throw new Error('Failed to fetch portfolios');
  return response.json();
}

// Fully blurred = the server omitted dollar values AND the owner opted out of
// public allocation. The viewer sees the row but no numbers — the requiresAuth
// stub state.
export function isFullyBlurred(p: Portfolio): boolean {
  return (
    p.visibility !== 'public' &&
    p.totalValue === null &&
    !p.allocation_public
  );
}

// The shared demo portfolio is a sample for visitors to explore, not a real
// competitor — the landing page ranks it dead last and the compare page hides
// it. Keyed by id since there's no is_demo column; the same id the mock-data
// fallback uses (src/lib/mockData.ts).
const DEMO_PORTFOLIO_ID = 'demo';
export function isDemoPortfolio(p: Portfolio): boolean {
  return p.id.toLowerCase() === DEMO_PORTFOLIO_ID;
}

// Comparable on the compare page = anything but fully blurred or the demo.
// Allocation-only rows qualify: the page reads only allocation %, which the
// server still returns for them.
export function isComparable(p: Portfolio): boolean {
  return !isFullyBlurred(p) && !isDemoPortfolio(p);
}

// `passive`: for callers that only need the roster (ids, visibility, access),
// not live prices — reuse the cache, no polling or refetch-on-focus.
export function usePortfolioList(loggedInAs: string | null, { passive = false }: { passive?: boolean } = {}) {
  return useQuery({
    queryKey: ['portfolios', loggedInAs],
    queryFn: () => fetchPortfolios(loggedInAs),
    staleTime: passive ? 10 * 60 * 1000 : 60 * 1000,
    gcTime: 10 * 60 * 1000, // Keep in cache for 10 minutes
    refetchInterval: passive ? false : () => getPollIntervalMs(),
    refetchOnWindowFocus: passive ? false : 'always',
    refetchOnReconnect: passive ? false : 'always',
  });
}
