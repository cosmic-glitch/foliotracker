import { useQuery } from '@tanstack/react-query';
import type { MarketMover } from '../components/MoversStrip';
import { isLiveMarketSession } from '../lib/market-hours';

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
  // From 52W high (api/_lib/high-52w.ts): raw value vs the best daily close of
  // the past 52 weeks (or of whatever history exists — `high52wSince`), ≤ 0.
  // Optional: absent from responses cached before the feature shipped.
  high52wChange?: number | null;
  high52wChangePercent?: number | null;
  regularHigh52wChange?: number | null;
  regularHigh52wChangePercent?: number | null;
  high52wSince?: string | null;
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
  lastUpdated?: string;
}

export interface PortfoliosResponse {
  portfolios: Portfolio[];
  count: number;
  maxPortfolios: number;
  canCreate: boolean;
  // Most-held tickers swinging ≥2% today; empty on quiet days. Two
  // independently-ranked lists, one per price basis — the strip shows `extended`
  // or `regular` depending on the effective Extended Hours state (see
  // ExtendedHoursContext), matching the holdings table and totals.
  movers?: {
    regular: MarketMover[];
    extended: MarketMover[];
    // Which basis `extended` is actually on: the extended-session-only move, or
    // the regular list it falls back to while nothing has traded outside
    // regular hours (see computeMarketMovers). Optional for pre-deploy caches
    // (treated as the regular fallback ⇒ no session label).
    extendedBasis?: 'extended-only' | 'regular';
  };
  // Total view events recorded site-wide today (Pacific day). Shown as a
  // social-proof hook on the movers strip's tab row. Optional so older cached
  // payloads degrade to no counter.
  viewsToday?: number;
}

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

export async function fetchPortfolios(loggedInAs: string | null): Promise<PortfoliosResponse> {
  const url = new URL(`${API_BASE_URL}/api/portfolios`, window.location.origin);
  if (loggedInAs) {
    url.searchParams.set('logged_in_as', loggedInAs);
  }
  const response = await fetch(url.toString(), { cache: 'no-store' });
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
    refetchInterval: passive ? false : () => isLiveMarketSession() ? 60 * 1000 : 30 * 60 * 1000,
    refetchOnWindowFocus: passive ? false : 'always',
    refetchOnReconnect: passive ? false : 'always',
  });
}
