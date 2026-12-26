import { Redis } from '@upstash/redis';
import { createHash } from 'crypto';
import type { DbPortfolioSnapshot, DbPortfolio, DbPriceCache, DbPortfolioListItem, Visibility } from './db.js';
import type { AthState } from './ath.js';

// Initialize Redis client
// Note: env var names have extra prefix from Vercel integration
const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_KV_REST_API_URL!,
  token: process.env.UPSTASH_REDIS_REST_KV_REST_API_TOKEN!,
});

// Key prefixes
const SNAPSHOT_PREFIX = 'snapshot:';
const ALL_SNAPSHOTS_KEY = 'all_snapshots';
const PORTFOLIO_PREFIX = 'portfolio:';
const PORTFOLIOS_LIST_KEY = 'portfolios_list';
const PORTFOLIO_COUNT_KEY = 'portfolio_count';
const PRICE_PREFIX = 'price:';

// Portfolio metadata type (without password_hash for security)
export interface CachedPortfolio {
  id: string;
  display_name: string | null;
  created_at: string;
  is_private: boolean;
  visibility: Visibility;
  // Consumers should read this with `?? true` to tolerate blobs cached before
  // the field was added in migration 010.
  allocation_public: boolean;
  // Read with `?? false` — blobs cached before migration 014 lack them, and
  // the list cache (setPortfoliosInRedis) never carries them.
  gains_owner_only?: boolean;
  changes_owner_only?: boolean;
  // List cache only (setPortfoliosInRedis); read with `?? false`.
  hidden_from_landing?: boolean;
}

/**
 * Get a single portfolio snapshot from Redis
 */
export async function getSnapshotFromRedis(portfolioId: string): Promise<DbPortfolioSnapshot | null> {
  try {
    const snapshot = await redis.get<DbPortfolioSnapshot>(`${SNAPSHOT_PREFIX}${portfolioId.toLowerCase()}`);
    return snapshot;
  } catch (error) {
    console.error('Redis get error:', error);
    return null;
  }
}

/**
 * Save a portfolio snapshot to Redis
 */
export async function setSnapshotInRedis(portfolioId: string, snapshot: DbPortfolioSnapshot): Promise<void> {
  try {
    const key = `${SNAPSHOT_PREFIX}${portfolioId.toLowerCase()}`;
    // Store individual snapshot
    await redis.set(key, snapshot);

    // Also update the all_snapshots set with this portfolio ID
    await redis.sadd(ALL_SNAPSHOTS_KEY, portfolioId.toLowerCase());
  } catch (error) {
    console.error('Redis set error:', error);
    // Don't throw - Redis is a cache, failure shouldn't break the app
  }
}

/**
 * Get all portfolio snapshots from Redis
 */
export async function getAllSnapshotsFromRedis(): Promise<DbPortfolioSnapshot[]> {
  try {
    // Get all portfolio IDs from the set
    const portfolioIds = await redis.smembers(ALL_SNAPSHOTS_KEY);

    if (!portfolioIds || portfolioIds.length === 0) {
      return [];
    }

    // Fetch all snapshots in parallel using mget
    const keys = portfolioIds.map(id => `${SNAPSHOT_PREFIX}${id}`);
    const snapshots = await redis.mget<DbPortfolioSnapshot[]>(...keys);

    // Filter out nulls
    return snapshots.filter((s): s is DbPortfolioSnapshot => s !== null);
  } catch (error) {
    console.error('Redis getAllSnapshots error:', error);
    return [];
  }
}

/**
 * Delete a portfolio snapshot from Redis
 */
export async function deleteSnapshotFromRedis(portfolioId: string): Promise<void> {
  try {
    const key = `${SNAPSHOT_PREFIX}${portfolioId.toLowerCase()}`;
    await redis.del(key);
    await redis.srem(ALL_SNAPSHOTS_KEY, portfolioId.toLowerCase());
  } catch (error) {
    console.error('Redis delete error:', error);
  }
}

// ============================================
// Portfolio metadata caching
// ============================================

/**
 * Get a single portfolio from Redis (without password_hash)
 */
export async function getPortfolioFromRedis(portfolioId: string): Promise<CachedPortfolio | null> {
  try {
    const portfolio = await redis.get<CachedPortfolio>(`${PORTFOLIO_PREFIX}${portfolioId.toLowerCase()}`);
    return portfolio;
  } catch (error) {
    console.error('Redis getPortfolio error:', error);
    return null;
  }
}

/**
 * Save a portfolio to Redis (without password_hash)
 */
export async function setPortfolioInRedis(portfolio: DbPortfolio): Promise<void> {
  try {
    const cached: CachedPortfolio = {
      id: portfolio.id,
      display_name: portfolio.display_name,
      created_at: portfolio.created_at,
      is_private: portfolio.is_private,
      visibility: portfolio.visibility,
      allocation_public: portfolio.allocation_public,
      gains_owner_only: portfolio.gains_owner_only,
      changes_owner_only: portfolio.changes_owner_only,
    };
    await redis.set(`${PORTFOLIO_PREFIX}${portfolio.id.toLowerCase()}`, cached);
  } catch (error) {
    console.error('Redis setPortfolio error:', error);
  }
}

/**
 * Delete a portfolio from Redis
 */
export async function deletePortfolioFromRedis(portfolioId: string): Promise<void> {
  try {
    await redis.del(`${PORTFOLIO_PREFIX}${portfolioId.toLowerCase()}`);
  } catch (error) {
    console.error('Redis deletePortfolio error:', error);
  }
}

/**
 * Get all portfolios list from Redis
 */
export async function getPortfoliosFromRedis(): Promise<CachedPortfolio[] | null> {
  try {
    const portfolios = await redis.get<CachedPortfolio[]>(PORTFOLIOS_LIST_KEY);
    return portfolios;
  } catch (error) {
    console.error('Redis getPortfolios error:', error);
    return null;
  }
}

/**
 * Save all portfolios list to Redis
 */
export async function setPortfoliosInRedis(portfolios: DbPortfolioListItem[]): Promise<void> {
  try {
    const cached: CachedPortfolio[] = portfolios.map(p => ({
      id: p.id,
      display_name: p.display_name,
      created_at: p.created_at,
      is_private: p.is_private,
      visibility: p.visibility,
      allocation_public: p.allocation_public,
      hidden_from_landing: p.hidden_from_landing,
    }));
    await redis.set(PORTFOLIOS_LIST_KEY, cached);
  } catch (error) {
    console.error('Redis setPortfolios error:', error);
  }
}

/**
 * Invalidate portfolios list cache
 */
export async function invalidatePortfoliosListCache(): Promise<void> {
  try {
    await redis.del(PORTFOLIOS_LIST_KEY);
  } catch (error) {
    console.error('Redis invalidatePortfoliosList error:', error);
  }
}

// ============================================
// Portfolio count caching
// ============================================

/**
 * Get portfolio count from Redis
 */
export async function getPortfolioCountFromRedis(): Promise<number | null> {
  try {
    const count = await redis.get<number>(PORTFOLIO_COUNT_KEY);
    return count;
  } catch (error) {
    console.error('Redis getPortfolioCount error:', error);
    return null;
  }
}

/**
 * Save portfolio count to Redis
 */
export async function setPortfolioCountInRedis(count: number): Promise<void> {
  try {
    await redis.set(PORTFOLIO_COUNT_KEY, count);
  } catch (error) {
    console.error('Redis setPortfolioCount error:', error);
  }
}

/**
 * Increment portfolio count in Redis
 */
export async function incrementPortfolioCount(): Promise<void> {
  try {
    await redis.incr(PORTFOLIO_COUNT_KEY);
  } catch (error) {
    console.error('Redis incrementPortfolioCount error:', error);
  }
}

/**
 * Decrement portfolio count in Redis
 */
export async function decrementPortfolioCount(): Promise<void> {
  try {
    await redis.decr(PORTFOLIO_COUNT_KEY);
  } catch (error) {
    console.error('Redis decrementPortfolioCount error:', error);
  }
}

// ============================================
// Price cache
// ============================================

/**
 * Get prices from Redis
 */
export async function getPricesFromRedis(tickers: string[]): Promise<Map<string, DbPriceCache>> {
  const result = new Map<string, DbPriceCache>();
  if (tickers.length === 0) return result;

  try {
    const keys = tickers.map(t => `${PRICE_PREFIX}${t}`);
    const prices = await redis.mget<(DbPriceCache | null)[]>(...keys);

    for (let i = 0; i < tickers.length; i++) {
      if (prices[i]) {
        result.set(tickers[i], prices[i]!);
      }
    }
  } catch (error) {
    console.error('Redis getPrices error:', error);
  }
  return result;
}

/**
 * Save prices to Redis
 */
export async function setPricesInRedis(prices: DbPriceCache[]): Promise<void> {
  if (prices.length === 0) return;

  try {
    const pipeline = redis.pipeline();
    for (const price of prices) {
      pipeline.set(`${PRICE_PREFIX}${price.ticker}`, price);
    }
    await pipeline.exec();
  } catch (error) {
    console.error('Redis setPrices error:', error);
  }
}

// ============================================
// Auth lookups: sessions, share links, viewer lists
// ============================================

// Read-through caches for the per-request auth checks. Uncached, each costs a
// cross-country Supabase round trip (functions run in iad1, Supabase in
// us-west-2: ~100–350 ms apiece, measured 2026-10) on every portfolio load.
// Every write path in db.ts invalidates explicitly; the TTL only bounds
// staleness from writes that bypass it (direct DB edits).
const AUTH_CACHE_TTL_SECONDS = 24 * 60 * 60;

export type AuthCacheKind = 'session' | 'share_link' | 'viewers';

// Session and share-link tokens are bearer secrets, so their keys carry a
// hash rather than the token itself. Viewer lists are keyed by portfolio id.
function authCacheKey(kind: AuthCacheKind, id: string): string {
  const keyId = kind === 'viewers' ? id.toLowerCase() : createHash('sha256').update(id).digest('hex');
  return `auth:${kind}:${keyId}`;
}

export async function getAuthCache<T>(kind: AuthCacheKind, id: string): Promise<T | null> {
  try {
    return await redis.get<T>(authCacheKey(kind, id));
  } catch (error) {
    console.error('Redis getAuthCache error:', error);
    return null;
  }
}

export async function setAuthCache(kind: AuthCacheKind, id: string, value: unknown): Promise<void> {
  try {
    await redis.set(authCacheKey(kind, id), value, { ex: AUTH_CACHE_TTL_SECONDS });
  } catch (error) {
    console.error('Redis setAuthCache error:', error);
  }
}

// Unlike the other cache writes, this throws: a swallowed failure would leave
// a revoked link or deleted session valid until the TTL runs out.
export async function deleteAuthCache(kind: AuthCacheKind, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await redis.del(...ids.map((id) => authCacheKey(kind, id)));
}

// ============================================
// All-time highs (landing page From ATH — api/_lib/ath.ts)
// ============================================

// Built once per trading date by the VM (ensureAthCache) and keyed by it, so
// it rolls over with no invalidation; readers fold in today's move. A
// same-day backfill shows up the next trading day.
const ATH_PREFIX = 'ath:v1:';
const ATH_FINALIZED_PREFIX = 'ath:v1:finalized:';
const ATH_TTL_SECONDS = 4 * 24 * 60 * 60; // outlives a long weekend's single key

export async function getAthFromRedis(tradingDate: string): Promise<Record<string, AthState> | null> {
  try {
    return await redis.get<Record<string, AthState>>(`${ATH_PREFIX}${tradingDate}`);
  } catch (error) {
    console.error('Redis getAth error:', error);
    return null;
  }
}

export async function setAthInRedis(tradingDate: string, states: Record<string, AthState>): Promise<void> {
  await redis.set(`${ATH_PREFIX}${tradingDate}`, states, { ex: ATH_TTL_SECONDS });
}

export async function isAthFinalizedInRedis(tradingDate: string): Promise<boolean> {
  try {
    return (await redis.get<number>(`${ATH_FINALIZED_PREFIX}${tradingDate}`)) === 1;
  } catch (error) {
    console.error('Redis isAthFinalized error:', error);
    return false;
  }
}

export async function setAthFinalizedInRedis(tradingDate: string): Promise<void> {
  await redis.set(`${ATH_FINALIZED_PREFIX}${tradingDate}`, 1, { ex: ATH_TTL_SECONDS });
}

// ============================================
// Landing-page benchmark pills (SPY, QQQ, ^KS11, ^N225)
// ============================================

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
  updatedAt: string;
}

const LANDING_BENCHMARKS_KEY = 'landing_benchmarks:v1';
const LANDING_BENCHMARKS_TTL_SECONDS = 4 * 24 * 60 * 60;

export async function getLandingBenchmarksFromRedis(): Promise<LandingBenchmark[] | null> {
  try {
    return await redis.get<LandingBenchmark[]>(LANDING_BENCHMARKS_KEY);
  } catch (error) {
    console.error('Redis getLandingBenchmarks error:', error);
    return null;
  }
}

export async function setLandingBenchmarksInRedis(benchmarks: LandingBenchmark[]): Promise<void> {
  try {
    await redis.set(LANDING_BENCHMARKS_KEY, benchmarks, { ex: LANDING_BENCHMARKS_TTL_SECONDS });
  } catch (error) {
    console.error('Redis setLandingBenchmarks error:', error);
  }
}
