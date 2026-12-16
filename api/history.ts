import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getPortfolio, getPortfolioSnapshot, getPortfolioDailyValues, authenticateRequest, isAllowedViewer, getShareLinkByToken, isShareLinkValid, type ShareLinkMode, type HistoryDataPoint } from './_lib/db.js';
import { getSnapshotFromRedis, getPortfolioFromRedis, setPortfolioInRedis, getHigh52wFromRedis, getHigh52wSeriesFromRedis, type CachedPortfolio } from './_lib/redis.js';
import { getCurrentTradingSessionRange } from './_lib/cache.js';

interface BenchmarkHistoryPoint {
  date: string;
  percentChange: number;
}

interface HistoryResponse {
  data: HistoryDataPoint[];
  regularData?: HistoryDataPoint[];
  benchmark: BenchmarkHistoryPoint[];
  lastUpdated: string;
  isStale: boolean;
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  const requestStart = Date.now();

  // Set CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  if (req.method !== 'GET') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  try {
    const portfolioId = req.query.id as string;
    const interval = (req.query.interval as string) === '1m' ? '1m' : '1d';
    const token = req.query.token as string;
    const password = req.query.password as string;
    const loggedInAs = (req.query.logged_in_as as string)?.toLowerCase();

    if (!portfolioId) {
      res.status(400).json({ error: 'Portfolio ID is required' });
      return;
    }

    // Check if portfolio exists - try Redis first, then DB
    let portfolio: CachedPortfolio | null = await getPortfolioFromRedis(portfolioId);
    if (!portfolio) {
      const dbPortfolio = await getPortfolio(portfolioId);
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
        };
      }
    }
    if (!portfolio) {
      res.status(404).json({ error: 'Portfolio not found' });
      return;
    }

    // Handle visibility-based authentication
    const shareToken = req.query.share_token as string;
    let authResult = { authenticated: false, isAdmin: false };
    let shareLinkMode: ShareLinkMode | null = null;

    if (shareToken) {
      const link = await getShareLinkByToken(shareToken);
      if (!link || link.portfolio_id !== portfolioId.toLowerCase() || !isShareLinkValid(link)) {
        res.status(401).json({ error: 'Share link invalid or expired' });
        return;
      }
      authResult = { authenticated: true, isAdmin: false };
      shareLinkMode = link.mode;
    } else if (token || password) {
      authResult = await authenticateRequest(portfolioId, token, password);
      if ((token || password) && !authResult.authenticated) {
        res.status(401).json({ error: 'Invalid password' });
        return;
      }
    }

    // Mirror api/portfolio.ts gating: restricted viewers on allocation-public
    // portfolios fall through but get the chart wiped (Line ~170) so direct
    // API calls cannot recover dollar values from history_*_json.
    let restricted = false;
    if (portfolio.visibility === 'private') {
      restricted = !authResult.authenticated;
    } else if (portfolio.visibility === 'selective') {
      const isViewer = !!loggedInAs && (await isAllowedViewer(portfolioId, loggedInAs));
      restricted = !authResult.authenticated && !isViewer;
    }
    const allocationPublic = portfolio.allocation_public ?? true;

    if (restricted && !allocationPublic) {
      res.status(200).json({
        data: [],
        benchmark: [],
        lastUpdated: new Date().toISOString(),
        isStale: true,
        requiresAuth: true,
      });
      return;
    }
    // Public portfolios + restricted+allocPublic viewers: fall through.

    // Portfolio History screen (?range=all): every recorded/backfilled day.
    // Folded into this endpoint because the Hobby plan caps the deployment at
    // 12 functions. Allocation-only viewers get weights (%) but no dollar
    // values, matching what api/portfolio.ts strips.
    if (req.query.range === 'all') {
      const allocationOnly =
        shareLinkMode === 'allocation_only' || (restricted && allocationPublic);
      const pid = portfolioId.toLowerCase();
      const { tradingDate } = getCurrentTradingSessionRange();
      const [rows, high52wStates, high52wPoints] = await Promise.all([
        getPortfolioDailyValues(portfolioId),
        allocationOnly ? null : getHigh52wFromRedis(tradingDate),
        allocationOnly ? null : getHigh52wSeriesFromRedis(tradingDate, pid),
      ]);
      // From 52W high (cash flows excluded, high-52w.ts) for the portfolio
      // page's headline + chart. Dollars, so never for allocation-only viewers.
      const high52wState = high52wStates?.[pid];
      const high52w = high52wState && high52wPoints ? { ...high52wState, points: high52wPoints } : null;
      const days = rows.map((r) => ({
        date: r.date,
        source: r.source,
        totalValue: allocationOnly ? null : r.total_value,
        holdings: r.holdings.map((h) => ({
          ticker: h.ticker,
          name: h.name,
          isStatic: h.isStatic,
          instrumentType: h.instrumentType,
          weight: r.total_value !== 0 ? (h.value / r.total_value) * 100 : 0,
          value: allocationOnly ? null : h.value,
        })),
      }));
      res.status(200).json({ displayName: portfolio.display_name, days, allocationOnly, high52w });
      return;
    }

    // Read from Redis first, fall back to DB
    let snapshotStart = Date.now();
    let snapshot = await getSnapshotFromRedis(portfolioId);
    console.log(`[TIMING] history.ts getSnapshotFromRedis: ${Date.now() - snapshotStart}ms`);

    if (!snapshot) {
      snapshotStart = Date.now();
      snapshot = await getPortfolioSnapshot(portfolioId);
      console.log(`[TIMING] history.ts getPortfolioSnapshot (fallback): ${Date.now() - snapshotStart}ms`);
    }

    if (!snapshot) {
      // No snapshot yet - return empty data
      const response: HistoryResponse = {
        data: [],
        benchmark: [],
        lastUpdated: new Date().toISOString(),
        isStale: true,
      };
      res.status(200).json(response);
      return;
    }

    // Return pre-computed chart data based on interval
    let data: HistoryDataPoint[] = [];
    let benchmark: BenchmarkHistoryPoint[] = [];

    let regularData: HistoryDataPoint[] | undefined;

    if (interval === '1m') {
      // Intraday data
      data = snapshot.history_1d_json || [];
      regularData = snapshot.regular_history_1d_json || [];
      // No benchmark for intraday
      benchmark = [];
    } else {
      // 30D daily data
      data = snapshot.history_30d_json || [];
      benchmark = snapshot.benchmark_30d_json || [];
    }

    // Allocation-only viewers (share-link allocation_only OR restricted viewer
    // with allocation_public ON) never render a chart. Return empty arrays as
    // defense-in-depth so direct API calls cannot recover dollar amounts.
    const allocationOnly =
      shareLinkMode === 'allocation_only' || (restricted && allocationPublic);
    if (allocationOnly) {
      data = [];
      if (regularData) regularData = [];
      benchmark = [];
    }

    // Check if snapshot is stale (more than 10 minutes old)
    const snapshotAge = Date.now() - new Date(snapshot.updated_at).getTime();
    const isStale = snapshotAge > 10 * 60 * 1000;

    const response: HistoryResponse = {
      data,
      ...(regularData && { regularData }),
      benchmark,
      lastUpdated: snapshot.updated_at,
      isStale,
    };

    console.log(`[TIMING] history.ts total: ${Date.now() - requestStart}ms (id=${portfolioId}, interval=${interval})`);
    res.status(200).json(response);
  } catch (error) {
    console.error('History API error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}
