import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getPortfolio, authenticateRequest, verifySessionToken, extractBearerToken, getPortfolioViewers, getPortfolioSnapshot, getCachedPrices, getShareLinkByToken, isShareLinkValid, type Visibility, type ShareLinkMode } from './_lib/db.js';
import { stripPortfolioForAllocationOnly } from './_lib/anonymize.js';
import type { ClosedTodayLine } from './_lib/day-flows.js';
import { getMarketStatus } from './_lib/cache.js';
import { getSnapshotFromRedis, getPortfolioFromRedis, setPortfolioInRedis, getPricesFromRedis, type CachedPortfolio } from './_lib/redis.js';

const BENCHMARK_TICKER = 'SPY';
const BENCHMARK_NAME = 'S&P 500';

interface Holding {
  ticker: string;
  name: string;
  shares: number;
  currentPrice: number;
  previousClose: number;
  value: number;
  allocation: number;
  dayChange: number;
  dayChangePercent: number;
  isStatic: boolean;
  instrumentType: string;
  costBasis: number | null;
  profitLoss: number | null;
  profitLossPercent: number | null;
  // Tolerates extra fields the snapshot carries (revenue, earnings,
  // forwardPE, 52w high, thirtyDayChange{,Percent}, etc.) without listing
  // every one here, and satisfies AnyHolding's constraint in anonymize.ts.
  [k: string]: unknown;
}

interface BenchmarkData {
  ticker: string;
  name: string;
  dayChangePercent: number;
}

interface PortfolioResponse {
  portfolioId: string;
  displayName: string | null;
  totalValue: number;
  totalDayChange: number;
  totalDayChangePercent: number;
  totalGain: number | null;
  totalGainPercent: number | null;
  holdings: Holding[];
  // Lines sold out today, still counted in the day change (day-flows.ts).
  dayClosed: ClosedTodayLine[];
  lastUpdated: string;
  isStale: boolean;
  marketStatus: string;
  benchmark: BenchmarkData | null;
  isPrivate: boolean;
  visibility: Visibility;
  viewers?: string[];
  staleTickers: string[];
  lastError?: string | null;
  lastErrorAt?: string | null;
  viewMode?: 'full' | 'allocation_only';
  // Set when viewMode === 'allocation_only' so the FE can pick the right banner copy.
  // 'share_link' = viewer arrived via a ?share=... token in allocation_only mode.
  // 'restricted' = viewer lacks owner-level permission on a portfolio that allows public allocation.
  viewSource?: 'share_link' | 'restricted';
  // True when the owner made the Changes tab owner-only and this viewer isn't
  // the owner — /api/holdings-history would 403, so the FE hides the tab.
  changesHidden: boolean;
  // Satisfies PortfolioResponseLike's index signature (anonymize.ts) so this
  // object can be passed to the generic stripPortfolioForAllocationOnly.
  [k: string]: unknown;
}

// Helper to time async operations
async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const start = Date.now();
  const result = await fn();
  console.log(`[TIMING] ${name}: ${Date.now() - start}ms`);
  return result;
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  const requestStart = Date.now();

  // Set CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  if (req.method !== 'GET') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  try {
    // Get portfolio ID from query
    const portfolioId = req.query.id as string;
    if (!portfolioId) {
      res.status(400).json({ error: 'Portfolio ID is required' });
      return;
    }

    // Check if portfolio exists - try Redis first, then DB
    let portfolio: CachedPortfolio | null = await timed('getPortfolioFromRedis', () => getPortfolioFromRedis(portfolioId));
    if (!portfolio) {
      const dbPortfolio = await timed('getPortfolio (fallback)', () => getPortfolio(portfolioId));
      if (dbPortfolio) {
        // Cache it for next time
        await setPortfolioInRedis(dbPortfolio);
        portfolio = {
          id: dbPortfolio.id,
          display_name: dbPortfolio.display_name,
          created_at: dbPortfolio.created_at,
          is_private: dbPortfolio.is_private,
          visibility: dbPortfolio.visibility,
          allocation_public: dbPortfolio.allocation_public,
          gains_owner_only: dbPortfolio.gains_owner_only,
          changes_owner_only: dbPortfolio.changes_owner_only,
        };
      }
    }
    if (!portfolio) {
      res.status(404).json({ error: 'Portfolio not found' });
      return;
    }

    // Handle visibility-based authentication. Viewer identity for selective
    // portfolios comes strictly from a verified Bearer session token (never an
    // unverified `logged_in_as` query param).
    const token = req.query.token as string;
    const password = req.query.password as string;
    const shareToken = req.query.share_token as string;
    const viewerToken = extractBearerToken(req.headers.authorization);

    // The auth check and the data reads below are independent, so they run
    // concurrently: back to back they cost a round trip each on a cold cache.
    const authPromise = (async () => {
      let authResult = { authenticated: false, isAdmin: false };
      let shareLinkMode: ShareLinkMode | null = null;
      // Owner (or admin) proven by token/password — the only viewer the
      // "show only to me" tab switches let through. Share links never count.
      let isOwner = false;

      const viewerSession = viewerToken
        ? await timed('verifySessionToken', () => verifySessionToken(viewerToken))
        : null;
      const verifiedViewerId = viewerSession ? viewerSession.portfolioId.toLowerCase() : null;
      const viewerMatchesOwner =
        !!viewerSession && (verifiedViewerId === portfolioId.toLowerCase() || viewerSession.isAdmin);

      // Share token: if present, validate and short-circuit visibility checks.
      if (shareToken) {
        const link = await timed('getShareLinkByToken', () => getShareLinkByToken(shareToken));
        if (!link || link.portfolio_id !== portfolioId.toLowerCase() || !isShareLinkValid(link)) {
          return { error: 'Share link invalid or expired' } as const;
        }
        authResult = { authenticated: true, isAdmin: false };
        shareLinkMode = link.mode;
        // An owner opening their own share link still sends their token.
        if (viewerMatchesOwner) {
          isOwner = true;
        } else if (token || password) {
          isOwner = (await timed('authenticateRequest', () => authenticateRequest(portfolioId, token, password))).authenticated;
        }
      } else if (token || password) {
        authResult = await timed('authenticateRequest', () => authenticateRequest(portfolioId, token, password));
        if (!authResult.authenticated) return { error: 'Invalid password' } as const;
        isOwner = true;
      } else if (viewerMatchesOwner) {
        authResult = { authenticated: true, isAdmin: viewerSession!.isAdmin };
        isOwner = true;
      }
      return { authResult, shareLinkMode, isOwner, verifiedViewerId };
    })();

    // Read from Redis first, fall back to DB
    const snapshotPromise = timed('getSnapshotFromRedis', () => getSnapshotFromRedis(portfolioId)).then(
      (s) => s ?? timed('getPortfolioSnapshot (fallback)', () => getPortfolioSnapshot(portfolioId))
    );
    // Benchmark data from price cache - try Redis first
    const pricesPromise = timed('getPricesFromRedis', () => getPricesFromRedis([BENCHMARK_TICKER])).then(
      (p) => (p.size > 0 ? p : timed('getCachedPrices (fallback)', () => getCachedPrices([BENCHMARK_TICKER])))
    );
    // Viewers if selective visibility (also answers the allowed-viewer check)
    const viewersPromise = portfolio.visibility === 'selective'
      ? timed('getPortfolioViewers', () => getPortfolioViewers(portfolioId))
      : Promise.resolve(undefined);

    const [auth, snapshot, cachedPrices, viewers] = await Promise.all([
      authPromise, snapshotPromise, pricesPromise, viewersPromise,
    ]);
    if ('error' in auth) {
      res.status(401).json({ error: auth.error });
      return;
    }
    const { authResult, shareLinkMode, isOwner, verifiedViewerId } = auth;
    const hideGains = !!portfolio.gains_owner_only && !isOwner;
    const changesHidden = !!portfolio.changes_owner_only && !isOwner;

    // Compute whether the viewer lacks owner-level access. Share-token viewers
    // are already marked `authenticated: true` above, so they bypass this.
    let restricted = false;
    if (portfolio.visibility === 'private') {
      restricted = !authResult.authenticated;
    } else if (portfolio.visibility === 'selective') {
      const isViewer = !!verifiedViewerId && !!viewers?.includes(verifiedViewerId);
      restricted = !authResult.authenticated && !isViewer;
    }
    // `?? true` tolerates Redis blobs cached before migration 010 added the field.
    const allocationPublic = portfolio.allocation_public ?? true;

    if (restricted && !allocationPublic) {
      // Owner has opted out of public allocation — return today's opaque stub.
      res.status(200).json({
        portfolioId,
        displayName: portfolio.display_name,
        isPrivate: portfolio.visibility === 'private',
        visibility: portfolio.visibility,
        requiresAuth: true,
      });
      return;
    }
    // If `restricted && allocationPublic`, fall through. The strip step at the
    // bottom of the handler anonymizes the response into allocation-only form.
    // Public portfolios: no auth required.

    if (!snapshot) {
      // No snapshot available yet - return empty state.
      // If the viewer is restricted-but-allocation-public, tag the placeholder
      // with viewMode so the FE shows the allocation-only banner instead of a
      // blank "snapshot pending" page.
      const emptyResponse: Record<string, unknown> = {
        portfolioId,
        displayName: portfolio.display_name,
        totalValue: 0,
        totalDayChange: 0,
        totalDayChangePercent: 0,
        totalGain: null,
        totalGainPercent: null,
        holdings: [],
        lastUpdated: new Date().toISOString(),
        marketStatus: 'unknown',
        benchmark: null,
        isPrivate: portfolio.visibility === 'private',
        visibility: portfolio.visibility,
        message: 'Snapshot not yet available. Please wait for the next refresh cycle.',
        changesHidden,
      };
      if (restricted && allocationPublic) {
        emptyResponse.viewMode = 'allocation_only';
        emptyResponse.viewSource = 'restricted';
      }
      res.status(200).json(emptyResponse);
      return;
    }

    let benchmark: BenchmarkData | null = null;
    const spyPrice = cachedPrices.get(BENCHMARK_TICKER);
    if (spyPrice) {
      benchmark = {
        ticker: BENCHMARK_TICKER,
        name: BENCHMARK_NAME,
        dayChangePercent: spyPrice.change_percent,
      };
    }

    // Check if snapshot is stale (more than 10 minutes old during market hours)
    const snapshotAge = Date.now() - new Date(snapshot.updated_at).getTime();
    const isStale = snapshotAge > 10 * 60 * 1000; // Stale if > 10 minutes old

    const response: PortfolioResponse = {
      portfolioId,
      displayName: portfolio.display_name,
      totalValue: snapshot.total_value,
      totalDayChange: snapshot.day_change,
      totalDayChangePercent: snapshot.day_change_percent,
      totalGain: snapshot.total_gain,
      totalGainPercent: snapshot.total_gain_percent,
      holdings: snapshot.holdings_json,
      dayClosed: snapshot.day_closed_json ?? [],
      lastUpdated: snapshot.updated_at,
      isStale,
      marketStatus: getMarketStatus(),
      benchmark,
      isPrivate: portfolio.visibility === 'private',
      visibility: portfolio.visibility,
      viewers: isOwner ? viewers : undefined,
      staleTickers: snapshot.stale_tickers ?? [],
      lastError: snapshot.last_error,
      lastErrorAt: snapshot.last_error_at,
      changesHidden,
    };

    // Owner-only CG tab: drop every cost-basis-derived field so the client's
    // hasCostBasis check hides the tab. Runs before the allocation-only strip,
    // which would otherwise keep profitLossPercent / totalGainPercent.
    if (hideGains) {
      response.holdings = response.holdings.map((h) => ({
        ...h,
        costBasis: null,
        profitLoss: null,
        profitLossPercent: null,
      }));
      response.totalGain = null;
      response.totalGainPercent = null;
    }

    // Anonymize when either (a) the viewer arrived via an allocation-only share
    // link, or (b) the viewer is restricted on a portfolio with allocation_public
    // turned on. `viewSource` lets the FE pick the right banner copy.
    const allocationOnly =
      shareLinkMode === 'allocation_only' || (restricted && allocationPublic);
    // Earlier this had an explicit `typeof response | (typeof response & { viewSource })`
    // annotation, but the spread of the generic stripPortfolioForAllocationOnly
    // result widened the literal back to PortfolioResponseLike's structural
    // shape (most fields optional), so TS reported PortfolioResponse fields
    // as missing. Letting inference run produces the right union shape.
    const viewSource: 'share_link' | 'restricted' =
      shareLinkMode === 'allocation_only' ? 'share_link' : 'restricted';
    const finalResponse = allocationOnly
      ? { ...stripPortfolioForAllocationOnly(response), viewSource }
      : response;

    console.log(`[TIMING] portfolio.ts total: ${Date.now() - requestStart}ms (id=${portfolioId})`);
    res.status(200).json(finalResponse);
  } catch (error) {
    console.error('Portfolio API error:', error);
    console.log(`[TIMING] portfolio.ts error after: ${Date.now() - requestStart}ms`);
    res.status(500).json({ error: 'Internal server error' });
  }
}
