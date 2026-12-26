import type { VercelRequest, VercelResponse } from '@vercel/node';
import bcrypt from 'bcryptjs';
import {
  getPortfolios,
  getPortfolio,
  getPortfolioCount,
  createPortfolio,
  deletePortfolio,
  getHoldings,
  setHoldings,
  recordHoldingsHistory,
  authenticateRequest,
  verifySessionToken,
  extractBearerToken,
  deleteSessionsForPortfolio,
  updatePortfolioSettings,
  isAllowedViewer,
  setPortfolioViewers,
  getAllPortfolioSnapshots,
  deletePortfolioSnapshot,
  recordSnapshotError,
  getAnalyticsData,
  getTodayViewCount,
  type Visibility,
  type DbPortfolioListItem,
  type DbPortfolioSnapshot,
} from './_lib/db.js';
import { getSymbolInfo, getQuote } from './_lib/yahoo.js';
import { refreshPortfolioSnapshot } from './_lib/snapshot.js';
import { dayTotals, holdingDayBase } from './_lib/day-flows.js';
import { computeThirtyDayMetrics, computeOneWeekMetrics } from './_lib/thirty-day.js';
import { isMarketOpen, isOvernight, getCurrentTradingSessionRange } from './_lib/cache.js';
import { fromAth, EMPTY_FROM_ATH } from './_lib/ath.js';
import {
  getAllSnapshotsFromRedis,
  getPortfoliosFromRedis,
  setPortfoliosInRedis,
  getPortfolioCountFromRedis,
  setPortfolioCountInRedis,
  invalidatePortfoliosListCache,
  incrementPortfolioCount,
  decrementPortfolioCount,
  deleteSnapshotFromRedis,
  deletePortfolioFromRedis,
  getAthFromRedis,
  getPricesFromRedis,
  getLandingBenchmarksFromRedis,
  type LandingBenchmark,
} from './_lib/redis.js';

const MAX_PORTFOLIOS = 10;

// Legacy format (string-based input)
interface LegacyHoldingInput {
  ticker: string;
  value: number; // in dollars
  costBasis?: number; // in dollars (optional)
}

interface LegacyParsedHoldings {
  holdings: LegacyHoldingInput[];
  errors: string[];
}

// New structured format
interface TradeableHoldingInput {
  ticker: string;
  shares: number;
  costBasisPerShare?: number;
}

interface StaticHoldingInput {
  name: string;
  value: number;
}

interface StructuredHoldingsInput {
  tradeable: TradeableHoldingInput[];
  static: StaticHoldingInput[];
}

interface ClassifiedHolding {
  ticker: string;
  shares: number;
  isStatic: boolean;
  name?: string;
  instrumentType?: string;
  price?: number;
  costBasis?: number; // total cost basis
  staticValue?: number;
}

interface ClassificationResult {
  tradeable: ClassifiedHolding[];
  static: ClassifiedHolding[];
  errors: string[];
}

// Preview response types
interface TradeablePreview {
  ticker: string;
  shares: number;
  name: string;
  instrumentType: string;
  currentPrice: number;
  currentValue: number;
  costBasis: number | null;
  unrealizedGain: number | null;
  unrealizedGainPercent: number | null;
}

interface StaticPreview {
  name: string;
  value: number;
  instrumentType: string;
}

// Check if input is new structured format
function isStructuredInput(input: unknown): input is StructuredHoldingsInput {
  return (
    typeof input === 'object' &&
    input !== null &&
    'tradeable' in input &&
    'static' in input &&
    Array.isArray((input as StructuredHoldingsInput).tradeable) &&
    Array.isArray((input as StructuredHoldingsInput).static)
  );
}

// Parse legacy string-based input (for backward compatibility)
function parseLegacyHoldingsInput(input: string): LegacyParsedHoldings {
  const holdingsMap = new Map<string, { value: number; costBasis?: number }>();
  const errors: string[] = [];
  const lines = input.trim().split('\n');

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let match = trimmed.match(/^(.+?):\s*(\d+(?:\.\d+)?)\s*(?:@\s*(\d+(?:\.\d+)?))?$/);
    if (!match) {
      match = trimmed.match(/^([A-Za-z0-9.]+)[\s,]+(\d+(?:\.\d+)?)$/);
    }

    if (match) {
      const ticker = match[1].trim();
      const value = parseFloat(match[2]) * 1000;
      const costBasis = match[3] ? parseFloat(match[3]) * 1000 : undefined;

      const existing = holdingsMap.get(ticker);
      if (existing) {
        holdingsMap.set(ticker, {
          value: existing.value + value,
          costBasis: existing.costBasis !== undefined || costBasis !== undefined
            ? (existing.costBasis || 0) + (costBasis || 0)
            : undefined,
        });
      } else {
        holdingsMap.set(ticker, { value, costBasis });
      }
    } else {
      errors.push(`Could not parse line: "${trimmed}"`);
    }
  }

  const holdings: LegacyHoldingInput[] = Array.from(holdingsMap.entries()).map(
    ([ticker, data]) => ({ ticker, value: data.value, costBasis: data.costBasis })
  );

  return { holdings, errors };
}

// Process structured input - validates tickers and gets current prices
async function processStructuredInput(input: StructuredHoldingsInput): Promise<ClassificationResult> {
  const tradeable: ClassifiedHolding[] = [];
  const staticHoldings: ClassifiedHolding[] = [];
  const errors: string[] = [];

  // Process tradeable holdings - validate each ticker
  for (const holding of input.tradeable) {
    if (!holding.ticker || holding.shares <= 0) {
      continue;
    }

    try {
      const quote = await getQuote(holding.ticker);
      if (quote && quote.currentPrice > 0) {
        const symbolInfo = await getSymbolInfo(holding.ticker).catch(() => null);
        const totalCostBasis = holding.costBasisPerShare
          ? holding.costBasisPerShare * holding.shares
          : undefined;

        tradeable.push({
          ticker: holding.ticker.toUpperCase(),
          shares: holding.shares,
          isStatic: false,
          name: symbolInfo?.name || holding.ticker,
          instrumentType: symbolInfo?.instrumentType || 'Other',
          price: quote.currentPrice,
          costBasis: totalCostBasis,
        });
      } else {
        errors.push(`Could not find ticker: ${holding.ticker}`);
      }
    } catch (e) {
      console.error(`Error looking up ${holding.ticker}:`, e);
      errors.push(`Could not find ticker: ${holding.ticker}`);
    }
  }

  // Process static holdings
  for (const holding of input.static) {
    const value = Number(holding.value);
    if (!holding.name || !Number.isFinite(value) || value === 0) {
      continue;
    }

    staticHoldings.push({
      ticker: holding.name,
      shares: 1,
      isStatic: true,
      name: holding.name,
      instrumentType: getStaticInstrumentType(holding.name, value),
      staticValue: value,
    });
  }

  return { tradeable, static: staticHoldings, errors };
}

function hasClassifiedHoldings(classification: ClassificationResult): boolean {
  return classification.tradeable.length > 0 || classification.static.length > 0;
}

// Validate classified holdings against DB constraints BEFORE any write, so bad
// input surfaces in the preview response instead of throwing during setHoldings.
function validateClassifiedHoldings(classification: ClassificationResult): string[] {
  const errors: string[] = [];

  // holdings.ticker is varchar(20); static holdings store their name there.
  for (const h of classification.static) {
    if (h.ticker.length > 20) {
      errors.push(`Static holding name too long (max 20 characters): "${h.ticker}"`);
    }
  }
  for (const h of classification.tradeable) {
    if (h.ticker.length > 20) {
      errors.push(`Ticker too long (max 20 characters): "${h.ticker}"`);
    }
  }

  // Primary key is (portfolio_id, ticker) — duplicates break the write.
  const seen = new Set<string>();
  const reported = new Set<string>();
  for (const h of [...classification.tradeable, ...classification.static]) {
    if (seen.has(h.ticker) && !reported.has(h.ticker)) {
      errors.push(`Duplicate holding: "${h.ticker}" appears more than once`);
      reported.add(h.ticker);
    }
    seen.add(h.ticker);
  }

  return errors;
}

// Determine instrument type for static holdings based on name
function getStaticInstrumentType(ticker: string, value?: number): string {
  if (value !== undefined && value < 0) {
    return 'Liabilities';
  }

  const lowerTicker = ticker.toLowerCase();
  if (lowerTicker.includes('cash') || lowerTicker.includes('savings') || lowerTicker.includes('checking')) {
    return 'Cash';
  } else if (lowerTicker.includes('real estate')) {
    return 'Real Estate';
  } else if (lowerTicker.includes('crypto')) {
    return 'Crypto';
  } else if (lowerTicker.includes('bonds')) {
    return 'Bonds';
  }
  return 'Other';
}

// Legacy classification: try price lookups, fallback to static (for backward compatibility)
async function classifyLegacyHoldings(
  holdings: LegacyHoldingInput[]
): Promise<ClassificationResult> {
  const tradeable: ClassifiedHolding[] = [];
  const staticHoldings: ClassifiedHolding[] = [];
  const errors: string[] = [];

  for (const holding of holdings) {
    try {
      const quote = await getQuote(holding.ticker);
      if (quote && quote.currentPrice > 0) {
        const symbolInfo = await getSymbolInfo(holding.ticker).catch(() => null);
        const shares = holding.value / quote.currentPrice;
        tradeable.push({
          ticker: holding.ticker,
          shares,
          isStatic: false,
          name: symbolInfo?.name || holding.ticker,
          instrumentType: symbolInfo?.instrumentType || 'Other',
          price: quote.currentPrice,
          costBasis: holding.costBasis,
        });
        continue;
      }
    } catch (e) {
      console.error(`Error classifying ${holding.ticker}:`, e);
    }

    // Fallback to static
    staticHoldings.push({
      ticker: holding.ticker,
      shares: 1,
      isStatic: true,
      name: holding.ticker,
      instrumentType: getStaticInstrumentType(holding.ticker),
      staticValue: holding.value,
      costBasis: holding.costBasis,
    });
  }

  return { tradeable, static: staticHoldings, errors };
}

// Build preview response with detailed info
function buildPreviewResponse(classification: ClassificationResult): {
  preview: true;
  tradeable: TradeablePreview[];
  static: StaticPreview[];
  errors?: string[];
} {
  const tradeablePreview: TradeablePreview[] = classification.tradeable.map((h) => {
    const currentValue = h.shares * (h.price || 0);
    const unrealizedGain = h.costBasis ? currentValue - h.costBasis : null;
    const unrealizedGainPercent = h.costBasis && h.costBasis > 0
      ? ((currentValue - h.costBasis) / h.costBasis) * 100
      : null;

    return {
      ticker: h.ticker,
      shares: h.shares,
      name: h.name || h.ticker,
      instrumentType: h.instrumentType || 'Other',
      currentPrice: h.price || 0,
      currentValue,
      costBasis: h.costBasis ?? null,
      unrealizedGain,
      unrealizedGainPercent,
    };
  });

  const staticPreview: StaticPreview[] = classification.static.map((h) => ({
    name: h.name || h.ticker,
    value: h.staticValue ?? 0,
    instrumentType: h.instrumentType || 'Other',
  }));

  return {
    preview: true,
    tradeable: tradeablePreview,
    static: staticPreview,
    ...(classification.errors.length > 0 && { errors: classification.errors }),
  };
}

// --- Market movers (landing-page ticker strip) ---
// "The names swinging the most today, weighted by how widely they're held":
// every live (non-static, market-priced) stock or ETF that anyone holds is a
// candidate — there is no minimum-holders floor. Ranked by √breadth × |move|,
// the product we treat as overall "noteworthiness": breadth (the holder count)
// is square-rooted so popularity counts with diminishing returns and the size of
// the move carries more weight. A thinly-held big mover can outrank a widely-held
// calm name (√1 × 7% = 7 beats √4 × 2% = 4), while a calm name still surfaces
// when enough people hold it. Mutual funds are excluded — they only price once a
// day.
//
// Names whose day move clears a per-type threshold — single-name stocks at ±2%,
// ETFs at ±1.5% (a diversified basket moves less, so a smaller swing is already
// notable) — are the "qualified" movers and lead the strip. To keep the first
// rows from coming up short on quiet days, we always return at least
// MOVER_MIN_COUNT names: when fewer than that qualify, the remaining slots are
// backfilled with the next-highest-ranked names by the same product (calmer
// ones). The genuine movers always lead.
//
// Two parallel rankings are returned — `regular` and `extended` — one per price
// basis. The regular move is recomputed from `regularMarketPrice` vs previous
// close, mirroring how usePortfolioData recomputes day change when Extended
// Hours is off. The extended move is the EXTENDED-SESSION-ONLY move — the
// latest pre/post-market print vs the regular-session close — NOT the full-day
// move the snapshot's `dayChangePercent` carries. With Extended Hours on, the
// viewer wants to know what's moving after the bell, and a name that ran 5% in
// the session and sat flat after-hours shouldn't crowd out one that's up 3%
// since the close. The strip renders whichever the viewer's effective Extended
// Hours state selects (extended outside the regular session unless the landing
// page's At Close switch is on; regular during it). Because the strip is ordered by
// |move|, the ranking — not just the displayed percentage — switches with the
// basis. While the regular session is in progress, or no name has an extended
// print yet, the extended-only move is noise or 0 and the ranking would be
// meaningless, so `extended` falls back to the regular list —
// and `extendedBasis` tells the client which happened, so the strip can label
// the extended-only ranking ("after-hours" / "pre-market") only when it's live.

// Ticker-level fundamentals carried alongside each mover so clicking a ticker
// in the landing strip opens the same ticker detail panel (revenue, earnings,
// P/E, 52-week high, etc.) the portfolio page's holdings table opens. These
// are public market data (not dollar-denominated portfolio holdings),
// identical across whoever holds the name, so we capture them from the
// canonical share-class holding. Any field can be null (ETFs lack
// revenue/earnings/P/E); the UI omits null rows.
// Mirrored in src/components/MoversStrip.tsx (separate build targets — keep in sync).
interface MoverFundamentals {
  marketCap: number | null;
  revenue: number | null;
  earnings: number | null;
  peRatio: number | null;
  forwardPE: number | null;
  forwardPENext: number | null;
  forwardPENext2: number | null;
  operatingMargin: number | null;
  revenueGrowth3Y: number | null;
  epsGrowth3Y: number | null;
  pctTo52WeekHigh: number | null;
  week52High: number | null;
}

interface MarketMover {
  ticker: string;
  // For the ticker detail panel's header and news gating.
  name: string;
  instrumentType: string;
  // Latest price on the same basis as changePercent: the regular-session price
  // for `regular`, and the latest pre/post-market price for `extended`.
  price: number;
  changePercent: number;
  // Both session prices plus the base they're measured from, so the ticker
  // detail panel can label the day's at-close and after-hours moves the same
  // way it does for a holding, whichever tab the mover was opened from.
  previousClose: number;
  regularPrice: number;
  extendedPrice: number;
  // The handles (portfolio ids) holding this name, in creation order. The
  // landing page re-orders them per viewer (self, then shared-with-me — see
  // `movers` in LandingPage.tsx); the strip renders as many as fit in its
  // compact ownership column, then adds "+N" for the rest.
  holders: string[];
  // Fundamentals for the ticker detail panel (see MoverFundamentals).
  fundamentals: MoverFundamentals;
}

const MOVER_STOCK_MIN_ABS_CHANGE_PCT = 2;
const MOVER_ETF_MIN_ABS_CHANGE_PCT = 1.5;
// Dust positions (e.g. a 0.02% holding) never qualify as top movers ahead of
// stocks that actually move the group's money. Widely held core positions
// (summed allocation ≥ 15% across portfolios) qualify at a lower move bar.
const MOVER_MIN_MAX_ALLOCATION_PCT = 0.5;
const MOVER_CORE_TOTAL_ALLOCATION_PCT = 15;
const MOVER_CORE_MIN_ABS_CHANGE_PCT = 0.75;
// Floor on how many names the strip shows — one mover per row in the pill
// (keep in sync with DISPLAY_COUNT in src/components/MoversStrip.tsx).
const MOVER_MIN_COUNT = 3;
// Ceiling on how many names the strip shows in aggregate — even on a wild day
// when dozens of names qualify, the expanded pill tops out here (the "N more"
// link reveals up to this many rows, never the full qualified count). The
// highest-ranked names by √totalAllocation × |move| make the cut. Enforced
// server-side so the payload — and the client's "N more" count, which is
// derived from the returned length — both respect the cap.
const MOVER_MAX_COUNT = 10;
// Dual share classes count as one company for breadth; the canonical ticker
// (value side) is what the strip displays.
const SHARE_CLASS_ALIASES: Record<string, string> = { GOOGL: 'GOOG' };
const DEMO_PORTFOLIO_ID = 'demo';

// Public ticker metadata + group ownership allocations (percentages only, no
// dollars) for TickerDetailModal opened from Movers, Pulse, Upcoming, Drivers,
// or any portfolio page.
interface TickerCatalogEntry {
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

interface PortfolioDriver {
  ticker: string;
  change: number;
}

interface PortfolioTopDrivers {
  day: PortfolioDriver[];
  regularDay: PortfolioDriver[];
  oneWeek: PortfolioDriver[];
  regularOneWeek: PortfolioDriver[];
  thirtyDay: PortfolioDriver[];
  regularThirtyDay: PortfolioDriver[];
}

function computeMarketMovers(
  portfolios: DbPortfolioListItem[],
  snapshotMap: Map<string, DbPortfolioSnapshot>
): {
  regular: MarketMover[];
  extended: MarketMover[];
  extendedBasis: 'extended-only' | 'regular';
} {
  const byTicker = new Map<
    string,
    {
      holders: Set<string>;
      allocByPortfolio: Map<string, number>;
      previousClose: number;
      priceExtended: number;
      priceRegular: number;
      changeExtended: number;
      changeRegular: number;
      fromCanonical: boolean;
      isEtf: boolean;
      name: string;
      instrumentType: string;
      fundamentals: MoverFundamentals;
    }
  >();

  for (const portfolio of portfolios) {
    if (portfolio.id.toLowerCase() === DEMO_PORTFOLIO_ID) continue;
    // Only portfolios whose tickers are already visible to everyone may
    // contribute (allocation_public=false keeps holdings private).
    const allocationPublic = portfolio.allocation_public ?? true;
    if (portfolio.visibility !== 'public' && !allocationPublic) continue;

    const snapshot = snapshotMap.get(portfolio.id);
    if (!snapshot) continue;

    for (const h of snapshot.holdings_json) {
      if (h.isStatic || !Number.isFinite(h.currentPrice) || h.currentPrice <= 0) continue;
      const eligible =
        h.instrumentType === 'Common Stock' || h.instrumentType === 'ETF';
      if (!eligible) continue;

      // Regular-hours move: regular-session close vs previous close. During
      // 23/5 overnight `previousClose` rolls to the 4 p.m. close, so use
      // `priorPreviousClose` when present to show the last completed regular
      // session's close-to-close move on the "At Close" view.
      const regPrice =
        Number.isFinite(h.regularMarketPrice) && h.regularMarketPrice > 0
          ? h.regularMarketPrice
          : h.currentPrice;
      const regPrevClose =
        typeof h.priorPreviousClose === 'number' &&
        Number.isFinite(h.priorPreviousClose) &&
        h.priorPreviousClose > 0
          ? h.priorPreviousClose
          : h.previousClose;
      const changeRegular =
        regPrevClose > 0
          ? ((regPrice - regPrevClose) / regPrevClose) * 100
          : 0;
      // Extended-only move: latest pre/post-market print vs the regular close.
      const changeExtended =
        regPrice > 0 ? ((h.currentPrice - regPrice) / regPrice) * 100 : 0;

      const fundamentals: MoverFundamentals = {
        marketCap: h.marketCap ?? null,
        revenue: h.revenue,
        earnings: h.earnings,
        peRatio: h.peRatio ?? null,
        forwardPE: h.forwardPE,
        forwardPENext: h.forwardPENext ?? null,
        forwardPENext2: h.forwardPENext2 ?? null,
        operatingMargin: h.operatingMargin,
        revenueGrowth3Y: h.revenueGrowth3Y,
        epsGrowth3Y: h.epsGrowth3Y,
        pctTo52WeekHigh: h.pctTo52WeekHigh,
        week52High: h.week52High ?? null,
      };

      const canonical = SHARE_CLASS_ALIASES[h.ticker] ?? h.ticker;
      const isCanonical = h.ticker === canonical;
      let entry = byTicker.get(canonical);
      if (!entry) {
        entry = {
          holders: new Set(),
          allocByPortfolio: new Map(),
          previousClose: h.previousClose,
          priceExtended: h.currentPrice,
          priceRegular: regPrice,
          changeExtended,
          changeRegular,
          fromCanonical: isCanonical,
          isEtf: h.instrumentType === 'ETF',
          name: h.name,
          instrumentType: h.instrumentType,
          fundamentals,
        };
        byTicker.set(canonical, entry);
      }
      entry.holders.add(portfolio.id);
      const alloc = Number.isFinite(h.allocation) && h.allocation > 0 ? h.allocation : 0;
      entry.allocByPortfolio.set(
        portfolio.id,
        (entry.allocByPortfolio.get(portfolio.id) ?? 0) + alloc,
      );
      // Share classes drift slightly; report the canonical ticker's own move
      // and its fundamentals.
      if (isCanonical && !entry.fromCanonical) {
        entry.previousClose = h.previousClose;
        entry.priceExtended = h.currentPrice;
        entry.priceRegular = regPrice;
        entry.changeExtended = changeExtended;
        entry.changeRegular = changeRegular;
        entry.name = h.name;
        entry.fundamentals = fundamentals;
        entry.fromCanonical = true;
      }
    }
  }

  // Candidate pool: every held stock/ETF across real portfolios, carrying both
  // price bases plus portfolio-weight impact stats.
  const candidates = Array.from(byTicker.entries()).map(([ticker, e]) => {
    let totalAllocation = 0;
    let maxAllocation = 0;
    for (const w of e.allocByPortfolio.values()) {
      totalAllocation += w;
      if (w > maxAllocation) maxAllocation = w;
    }
    return {
      ticker,
      previousClose: e.previousClose,
      priceExtended: e.priceExtended,
      priceRegular: e.priceRegular,
      changeExtended: e.changeExtended,
      changeRegular: e.changeRegular,
      numPortfolios: e.holders.size,
      totalAllocation,
      maxAllocation,
      // Holder handles in insertion (creation) order — matches the Users list.
      holders: Array.from(e.holders),
      isEtf: e.isEtf,
      name: e.name,
      instrumentType: e.instrumentType,
      fundamentals: e.fundamentals,
    };
  });

  // Rank one price basis by impact: √totalAllocation × |move|. Weighting by
  // group allocation keeps tiny dust positions (e.g. 0.02% KHC) from beating
  // core shared positions (META/GOOG/NVDA) while still letting a big single-
  // holder swing on a meaningful position surface.
  const rankBy = (
    pickChange: (c: (typeof candidates)[number]) => number,
    pickPrice: (c: (typeof candidates)[number]) => number
  ): MarketMover[] => {
    const scored = candidates
      .map((c) => {
        const changePercent = pickChange(c);
        const weight = Math.max(c.totalAllocation, 0.01);
        return {
          ticker: c.ticker,
          price: pickPrice(c),
          changePercent,
          previousClose: c.previousClose,
          regularPrice: c.priceRegular,
          extendedPrice: c.priceExtended,
          numPortfolios: c.numPortfolios,
          totalAllocation: c.totalAllocation,
          maxAllocation: c.maxAllocation,
          impactScore: Math.sqrt(weight) * Math.abs(changePercent),
          holders: c.holders,
          isEtf: c.isEtf,
          name: c.name,
          instrumentType: c.instrumentType,
          fundamentals: c.fundamentals,
        };
      })
      .sort((a, b) => b.impactScore - a.impactScore);

    const qualified = scored.filter((c) => {
      if (c.maxAllocation < MOVER_MIN_MAX_ALLOCATION_PCT) return false;
      const absMove = Math.abs(c.changePercent);
      const stdThreshold = c.isEtf
        ? MOVER_ETF_MIN_ABS_CHANGE_PCT
        : MOVER_STOCK_MIN_ABS_CHANGE_PCT;
      if (absMove >= stdThreshold) return true;
      return (
        c.totalAllocation >= MOVER_CORE_TOTAL_ALLOCATION_PCT &&
        absMove >= MOVER_CORE_MIN_ABS_CHANGE_PCT
      );
    });

    // Cap the qualified leaders at MOVER_MAX_COUNT (they're already rank-sorted,
    // so this keeps the most noteworthy). The backfill below only fires when
    // fewer than MOVER_MIN_COUNT qualify, preferring non-dust positions so tiny
    // holdings never displace real positions on quiet days or trip post-AH gating.
    const result = qualified.slice(0, MOVER_MAX_COUNT);
    if (result.length < MOVER_MIN_COUNT) {
      const chosen = new Set(result.map((c) => c.ticker));
      const nonDust = scored.filter((c) => c.maxAllocation >= MOVER_MIN_MAX_ALLOCATION_PCT);
      for (const c of nonDust) {
        if (result.length >= MOVER_MIN_COUNT) break;
        if (!chosen.has(c.ticker)) {
          result.push(c);
          chosen.add(c.ticker);
        }
      }
      for (const c of scored) {
        if (result.length >= MOVER_MIN_COUNT) break;
        if (!chosen.has(c.ticker)) {
          result.push(c);
          chosen.add(c.ticker);
        }
      }
    }

    return result.map(({ ticker, name, instrumentType, price, changePercent, previousClose, regularPrice, extendedPrice, holders, fundamentals }) => ({
      ticker,
      name,
      instrumentType,
      price,
      changePercent,
      previousClose,
      regularPrice,
      extendedPrice,
      holders,
      fundamentals,
    }));
  };

  const regular = rankBy(
    (c) => c.changeRegular,
    (c) => c.priceRegular
  );
  // The extended-only basis is live only outside the regular session AND once
  // some name has actually printed. During regular hours currentPrice (last
  // 1-minute bar) and regularMarketPrice (quote tick) differ by noise on nearly
  // every ticker, so a bare non-zero check would flip the basis to
  // "extended-only" all session long and rank the strip by 1-minute jitter
  // (labelled "after-hours" on the client — the bug this gate fixes). With no
  // extended print yet (session just closed / pre-market not yet trading),
  // every extended-only move is 0 and the ranking would backfill arbitrary
  // flat names; serve the regular list in both cases.
  const hasExtendedActivity =
    !isMarketOpen() && candidates.some((c) => c.changeExtended !== 0);
  // During overnight, `regularMarketPrice === previousClose` for equities/ETFs,
  // so `regular` is all 0.00%. Return an empty list instead of backfilling
  // arbitrary 0.00% tickers before overnight prints arrive (or during a v7 blip).
  const extended = hasExtendedActivity
    ? rankBy(
        (c) => c.changeExtended,
        (c) => c.priceExtended
      )
    : isOvernight()
    ? []
    : regular;
  return {
    regular,
    extended,
    extendedBasis: hasExtendedActivity ? 'extended-only' : 'regular',
  };
}

// Build a compact public catalog of every non-static ticker held across active
// non-demo portfolios (prices, fundamentals, and allocation % per holder).
// Drives (a) opening TickerDetailModal from Pulse, Upcoming, or personal
// Drivers even when a ticker isn't in Top movers, and (b) the "Held by the
// group" bar section inside TickerDetailModal without extra API calls.
function buildTickerCatalog(
  portfolios: DbPortfolioListItem[],
  snapshotMap: Map<string, DbPortfolioSnapshot>,
): Record<string, TickerCatalogEntry> {
  const map = new Map<
    string,
    {
      entry: TickerCatalogEntry;
      allocByPortfolio: Map<string, number>;
      fromCanonical: boolean;
    }
  >();

  for (const portfolio of portfolios) {
    if (portfolio.id.toLowerCase() === DEMO_PORTFOLIO_ID) continue;
    const allocationPublic = portfolio.allocation_public ?? true;
    if (portfolio.visibility !== 'public' && !allocationPublic) continue;

    const snapshot = snapshotMap.get(portfolio.id);
    if (!snapshot) continue;

    for (const h of snapshot.holdings_json) {
      if (h.isStatic || !Number.isFinite(h.currentPrice) || h.currentPrice <= 0) continue;

      const canonical = SHARE_CLASS_ALIASES[h.ticker] ?? h.ticker;
      const isCanonical = h.ticker === canonical;
      const regPrice =
        Number.isFinite(h.regularMarketPrice) && h.regularMarketPrice > 0
          ? h.regularMarketPrice
          : h.currentPrice;
      const fundamentals: MoverFundamentals = {
        marketCap: h.marketCap ?? null,
        revenue: h.revenue,
        earnings: h.earnings,
        peRatio: h.peRatio ?? null,
        forwardPE: h.forwardPE,
        forwardPENext: h.forwardPENext ?? null,
        forwardPENext2: h.forwardPENext2 ?? null,
        operatingMargin: h.operatingMargin,
        revenueGrowth3Y: h.revenueGrowth3Y,
        epsGrowth3Y: h.epsGrowth3Y,
        pctTo52WeekHigh: h.pctTo52WeekHigh,
        week52High: h.week52High ?? null,
      };

      let rec = map.get(canonical);
      if (!rec) {
        rec = {
          entry: {
            ticker: canonical,
            name: h.name,
            instrumentType: h.instrumentType,
            price: h.currentPrice,
            previousClose: h.previousClose,
            regularPrice: regPrice,
            extendedPrice: h.currentPrice,
            fundamentals,
            holders: [],
          },
          allocByPortfolio: new Map(),
          fromCanonical: isCanonical,
        };
        map.set(canonical, rec);
      } else if (isCanonical && !rec.fromCanonical) {
        rec.entry.name = h.name;
        rec.entry.instrumentType = h.instrumentType;
        rec.entry.price = h.currentPrice;
        rec.entry.previousClose = h.previousClose;
        rec.entry.regularPrice = regPrice;
        rec.entry.extendedPrice = h.currentPrice;
        rec.entry.fundamentals = fundamentals;
        rec.fromCanonical = true;
      }

      if (Number.isFinite(h.allocation) && h.allocation > 0) {
        rec.allocByPortfolio.set(
          portfolio.id,
          (rec.allocByPortfolio.get(portfolio.id) ?? 0) + h.allocation,
        );
      }
    }
  }

  const catalog: Record<string, TickerCatalogEntry> = {};
  for (const [ticker, { entry, allocByPortfolio }] of map.entries()) {
    entry.holders = Array.from(allocByPortfolio.entries())
      .map(([id, allocation]) => ({ id, allocation: Math.round(allocation * 10) / 10 }))
      .sort((a, b) => b.allocation - a.allocation || a.id.localeCompare(b.id));
    catalog[ticker] = entry;
  }
  return catalog;
}

// Top 3 tradeable dollar P&L drivers for the signed-in owner's own portfolio
// across 1D, 1W, and 30D (both extended and regular bases). Consolidates share
// classes (GOOGL → GOOG). Returned ONLY to the portfolio's own owner.
function computeOwnerTopDrivers(
  snapshot: DbPortfolioSnapshot,
  hasPriorCloseBasis: boolean,
): PortfolioTopDrivers {
  const sumInto = (m: Map<string, number>, ticker: string, delta: number) => {
    if (!Number.isFinite(delta)) return;
    m.set(ticker, (m.get(ticker) ?? 0) + delta);
  };
  const topN = (m: Map<string, number>, n = 3): PortfolioDriver[] =>
    Array.from(m.entries())
      .filter(([, v]) => Math.abs(v) >= 1)
      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
      .slice(0, n)
      .map(([ticker, change]) => ({ ticker, change }));

  const day = new Map<string, number>();
  const regularDay = new Map<string, number>();
  const oneWeek = new Map<string, number>();
  const regularOneWeek = new Map<string, number>();
  const thirtyDay = new Map<string, number>();
  const regularThirtyDay = new Map<string, number>();

  for (const h of snapshot.holdings_json) {
    if (h.isStatic) continue;
    const canonical = SHARE_CLASS_ALIASES[h.ticker] ?? h.ticker;
    const regPrice =
      Number.isFinite(h.regularMarketPrice) && h.regularMarketPrice > 0
        ? h.regularMarketPrice
        : h.currentPrice;
    const regDeltaFromExt = h.shares * (regPrice - h.currentPrice);

    sumInto(day, canonical, h.dayChange);

    if (hasPriorCloseBasis) {
      const priorClose =
        typeof h.priorPreviousClose === 'number' && h.priorPreviousClose > 0
          ? h.priorPreviousClose
          : h.previousClose;
      sumInto(regularDay, canonical, h.shares * (regPrice - priorClose));
    } else {
      const base = holdingDayBase(h);
      sumInto(regularDay, canonical, h.shares * regPrice - base.dayBaseValue - base.dayFlow);
    }

    if (typeof h.oneWeekChange === 'number' && Number.isFinite(h.oneWeekChange)) {
      sumInto(oneWeek, canonical, h.oneWeekChange);
      sumInto(regularOneWeek, canonical, h.oneWeekChange + regDeltaFromExt);
    }
    if (typeof h.thirtyDayChange === 'number' && Number.isFinite(h.thirtyDayChange)) {
      sumInto(thirtyDay, canonical, h.thirtyDayChange);
      sumInto(regularThirtyDay, canonical, h.thirtyDayChange + regDeltaFromExt);
    }
  }

  return {
    day: topN(day),
    regularDay: topN(regularDay),
    oneWeek: topN(oneWeek),
    regularOneWeek: topN(regularOneWeek),
    thirtyDay: topN(thirtyDay),
    regularThirtyDay: topN(regularThirtyDay),
  };
}

// Fallback landing benchmarks built from Redis `price:*` (+ any snapshot's
// `benchmark_30d_json` for SPY) when `landing_benchmarks:v1` is cold (e.g.
// immediately after deploy before the next VM refresh tick).
const FALLBACK_LANDING_BENCHMARKS = [
  { ticker: 'SPY', label: 'S&P 500' },
  { ticker: 'QQQ', label: 'Nasdaq' },
  { ticker: '^KS11', label: 'KOSPI' },
  { ticker: '^N225', label: 'Nikkei' },
] as const;

async function fallbackLandingBenchmarks(
  snapshots: DbPortfolioSnapshot[],
): Promise<LandingBenchmark[]> {
  const prices = await getPricesFromRedis(FALLBACK_LANDING_BENCHMARKS.map((b) => b.ticker));

  const bench30d = snapshots.find((s) => (s.benchmark_30d_json?.length ?? 0) >= 2)?.benchmark_30d_json;
  let spyThirtyDayPct: number | null = null;
  let spyOneWeekPct: number | null = null;
  if (bench30d && bench30d.length >= 2) {
    const last = bench30d[bench30d.length - 1];
    spyThirtyDayPct = last.percentChange;
    const anchor = bench30d[Math.max(0, bench30d.length - 6)];
    const baseFactor = 1 + anchor.percentChange / 100;
    const lastFactor = 1 + last.percentChange / 100;
    if (baseFactor > 0) spyOneWeekPct = (lastFactor / baseFactor - 1) * 100;
  }

  const out: LandingBenchmark[] = [];
  for (const { ticker, label } of FALLBACK_LANDING_BENCHMARKS) {
    const quote = prices.get(ticker);
    if (!quote || !(quote.current_price > 0)) continue;
    const dayPct =
      quote.previous_close > 0
        ? ((quote.current_price - quote.previous_close) / quote.previous_close) * 100
        : quote.change_percent;
    const isSpy = ticker === 'SPY';
    out.push({
      ticker,
      label,
      dayChangePercent: Number.isFinite(dayPct) ? dayPct : null,
      regularDayChangePercent: Number.isFinite(dayPct) ? dayPct : null,
      oneWeekChangePercent: isSpy ? spyOneWeekPct : null,
      regularOneWeekChangePercent: isSpy ? spyOneWeekPct : null,
      thirtyDayChangePercent: isSpy ? spyThirtyDayPct : null,
      regularThirtyDayChangePercent: isSpy ? spyThirtyDayPct : null,
      athChangePercent: null,
      regularAthChangePercent: null,
      updatedAt: quote.updated_at,
    });
  }
  return out;
}

// A portfolio's 1D ("Top today") move is *unknown* — not flat — when every
// market-priced holding is a once-daily fund (mutual fund / money market) whose
// NAV hasn't repriced for today's session yet. The stale-NAV reset (see
// applyDailyNavStaleReset in snapshot.ts) collapses such a fund's previousClose
// to its currentPrice, zeroing the day change on both price bases, so a
// funds-only portfolio reads a hard 0% during market hours. Left alone, that 0%
// would crown an all-mutual-fund portfolio "Top today" on a red day even though
// its move simply wasn't known yet. We surface this so the landing page renders
// "—" for the day move and skips the row in the leaderboard.
//
// Strict by design: any non-fund tradeable holding (a stock/ETF that prices
// live) makes the day move knowable, so the portfolio is NOT flagged. Static
// holdings don't price intraday and aren't considered. Self-heals once the new
// NAV publishes — currentPrice then diverges from previousClose, so the
// signature no longer matches. Only affects 1D; the 30D move stays knowable.
function isDayChangeUnknown(snapshot: DbPortfolioSnapshot, usePriorClose = false): boolean {
  const tradeable = snapshot.holdings_json.filter((h) => !h.isStatic);
  if (tradeable.length === 0) return false;
  return tradeable.every((h) => {
    const isOnceDailyFund =
      h.instrumentType === 'Mutual Fund' || h.instrumentType === 'Money Market';
    if (!isOnceDailyFund) return false;
    // Stale-NAV reset signature: flat across both price bases (the reset sets
    // previousClose = currentPrice; regularMarketPrice already equals it).
    // On the "At Close" view during overnight, compare against priorPreviousClose
    // when present so a funds-only portfolio shows its last closing move.
    const regPrice =
      Number.isFinite(h.regularMarketPrice) && h.regularMarketPrice > 0
        ? h.regularMarketPrice
        : h.currentPrice;
    const prevClose =
      usePriorClose && typeof h.priorPreviousClose === 'number' && h.priorPreviousClose > 0
        ? h.priorPreviousClose
        : h.previousClose;
    if (usePriorClose) return prevClose === regPrice;
    return prevClose === h.currentPrice && prevClose === regPrice;
  });
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  const requestStart = Date.now();

  // Set CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  const ADMIN_HASH = '$2b$10$PHYCpLb5/4zFCetogpu3G.U3oNv6M6z7hHoL/wzaWVxSk.kq8Uucm';
  // The owner's own session opens analytics too (mirrored in src/lib/auth.ts).
  // Analytics only — it gets no other admin power.
  const ANALYTICS_OWNER_ID = 'av';

  try {
    // Handle analytics action (admin-only)
    if (req.method === 'GET' && req.query.action === 'analytics') {
      const token = req.query.token as string;
      const password = req.query.password as string;

      if (!token && !password) {
        res.status(401).json({ error: 'Admin password required' });
        return;
      }

      // Token auth first: an admin session, or the owner's own session.
      let isAdmin = false;
      if (token) {
        const session = await verifySessionToken(token);
        isAdmin = !!session && (session.isAdmin || session.portfolioId === ANALYTICS_OWNER_ID);
      }
      if (!isAdmin && password) {
        isAdmin = await bcrypt.compare(password, ADMIN_HASH);
      }

      if (!isAdmin) {
        res.status(401).json({ error: 'Invalid admin password' });
        return;
      }

      const days = parseInt(req.query.days as string) || 30;
      const excludeViewersParam = (req.query.excludeViewers as string) || '';
      const excludeViewerIds = excludeViewersParam
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
      const data = await getAnalyticsData(days, { excludeViewerIds });
      res.status(200).json(data);
      return;
    }

    if (req.method === 'GET') {
      // List all portfolios with summary data from pre-computed snapshots.
      // Viewer identity MUST come from a verified session token (never an
      // unverified `logged_in_as` query param). Invalid/expired tokens degrade
      // to an anonymous view so the public landing page never 401s.
      const viewerToken =
        extractBearerToken(req.headers.authorization) ??
        (typeof req.query.token === 'string' && req.query.token ? req.query.token : null);
      const viewerSession = viewerToken ? await verifySessionToken(viewerToken) : null;
      const verifiedViewerId = viewerSession ? viewerSession.portfolioId.toLowerCase() : null;
      const isViewerAdmin = viewerSession?.isAdmin ?? false;

      // Get portfolios - try Redis first, then DB
      let t0 = Date.now();
      let portfolios = await getPortfoliosFromRedis();
      console.log(`[TIMING] portfolios.ts getPortfoliosFromRedis: ${Date.now() - t0}ms (found ${portfolios?.length ?? 0})`);
      if (!portfolios) {
        t0 = Date.now();
        portfolios = await getPortfolios();
        console.log(`[TIMING] portfolios.ts getPortfolios (fallback): ${Date.now() - t0}ms`);
        // Cache for next time
        await setPortfoliosInRedis(portfolios);
      }
      // Inactive portfolios flagged hidden_from_landing drop out of the list,
      // the movers and every landing total; their own page stays reachable.
      portfolios = portfolios.filter((p) => !(p.hidden_from_landing ?? false));

      // Get count - try Redis first, then DB
      t0 = Date.now();
      let count = await getPortfolioCountFromRedis();
      console.log(`[TIMING] portfolios.ts getPortfolioCountFromRedis: ${Date.now() - t0}ms (found ${count})`);
      if (count === null) {
        t0 = Date.now();
        count = await getPortfolioCount();
        console.log(`[TIMING] portfolios.ts getPortfolioCount (fallback): ${Date.now() - t0}ms`);
        // Cache for next time
        await setPortfolioCountInRedis(count);
      }

      // Get all snapshots - try Redis first, fall back to DB
      t0 = Date.now();
      let snapshots = await getAllSnapshotsFromRedis();
      console.log(`[TIMING] portfolios.ts getAllSnapshotsFromRedis: ${Date.now() - t0}ms (found ${snapshots.length})`);

      if (snapshots.length === 0) {
        t0 = Date.now();
        snapshots = await getAllPortfolioSnapshots();
        console.log(`[TIMING] portfolios.ts getAllPortfolioSnapshots (fallback): ${Date.now() - t0}ms`);
      }
      const snapshotMap = new Map(snapshots.map((s) => [s.portfolio_id, s]));
      // From ATH states, built daily by the VM (ath.ts). A cold cache leaves
      // the figures "—" until its next tick. Landing benchmark par-lines are
      // read alongside in parallel.
      const [athMapRaw, cachedBenchmarks] = await Promise.all([
        getAthFromRedis(getCurrentTradingSessionRange().tradingDate),
        getLandingBenchmarksFromRedis(),
      ]);
      const athMap = athMapRaw ?? {};
      const benchmarks =
        cachedBenchmarks && cachedBenchmarks.length > 0
          ? cachedBenchmarks
          : await fallbackLandingBenchmarks(snapshots);

      // Build response with visibility checks.
      // Three cases per row:
      //   hideAllValues    — restricted viewer + allocation_public=FALSE → null everything (today's blur).
      //   hideDollarsOnly  — restricted viewer + allocation_public=TRUE  → null dollars, keep %-changes
      //                                                                   so the LP can show "+X.XX% today".
      //   full             — owner / allowed viewer → unchanged.
      const portfoliosWithSummary = await Promise.all(
        portfolios.map(async (portfolio) => {
          const isOwner = verifiedViewerId === portfolio.id.toLowerCase();
          const isAllowed = verifiedViewerId
            ? await isAllowedViewer(portfolio.id, verifiedViewerId)
            : false;
          const restricted =
            !isViewerAdmin &&
            ((portfolio.visibility === 'private' && !isOwner) ||
              (portfolio.visibility === 'selective' && !isOwner && !isAllowed));
          // `?? true` tolerates Redis blobs cached before migration 010.
          const allocationPublic = portfolio.allocation_public ?? true;
          const hideAllValues = restricted && !allocationPublic;
          const hideDollarsOnly = restricted && allocationPublic;

          const snapshot = snapshotMap.get(portfolio.id);

          // Compute regular-hours totals from holdings' regularMarketPrice and
          // peak-potential (what-if-all-hit-52w-high) in a single pass. Shared
          // between full-access and hideDollarsOnly branches.
          let peakPotentialValue = 0;
          if (snapshot) {
            for (const h of snapshot.holdings_json) {
              peakPotentialValue += !h.isStatic && h.week52High != null && h.week52High > 0
                ? h.shares * h.week52High
                : h.value;
            }
          }
          // Trade-aware, like the snapshot's own day change (day-flows.ts).
          // During 23/5 overnight `previousClose` rolls to the 4 p.m. close;
          // when `priorPreviousClose` is present, compute the "At Close" view
          // against the prior session's close so users can recap the last
          // regular session without seeing 0%.
          const hasPriorCloseBasis =
            snapshot?.holdings_json.some(
              (h) => !h.isStatic && typeof h.priorPreviousClose === 'number' && h.priorPreviousClose > 0,
            ) ?? false;
          const regular = hasPriorCloseBasis
            ? dayTotals(
                (snapshot?.holdings_json ?? []).map((h) => ({
                  ...h,
                  previousClose:
                    typeof h.priorPreviousClose === 'number' && h.priorPreviousClose > 0
                      ? h.priorPreviousClose
                      : h.previousClose,
                  dayBaseValue: undefined,
                  dayFlow: undefined,
                  dayFlowWeighted: undefined,
                })),
                undefined,
                (h) => (h.isStatic ? h.value : h.shares * h.regularMarketPrice),
              )
            : dayTotals(
                snapshot?.holdings_json ?? [],
                snapshot?.day_closed_json,
                (h) => (h.isStatic ? h.value : h.shares * h.regularMarketPrice),
              );
          const regularTotalValue = regular.value;
          const regularDayChange = regular.dayChange;
          const regularDayChangePercent = regular.dayChangePercent;

          // True when today's 1D move can't be known yet (funds-only portfolio,
          // NAV not repriced). FE renders "—" and drops it from "Top today".
          const dayChangeUnknown = snapshot ? isDayChangeUnknown(snapshot, false) : false;
          const regularDayChangeUnknown = snapshot ? isDayChangeUnknown(snapshot, true) : false;

          // 30D figures from the flow-adjusted actual-history series
          // (api/_lib/thirty-day.ts): dollar gain strips deposits/withdrawals,
          // % is Time-Weighted Return (apples-to-apples for the leaderboard).
          // Null when no prior recorded day exists yet (brand-new portfolio) so
          // the FE renders "—" and omits it from the ranking.
          const ext30d = snapshot
            ? computeThirtyDayMetrics(snapshot.history_30d_json, snapshot.total_value)
            : { change: null, changePercent: null, windowStart: null };
          const reg30d = snapshot
            ? computeThirtyDayMetrics(snapshot.history_30d_json, regularTotalValue)
            : { change: null, changePercent: null, windowStart: null };
          const thirtyDayWindowStart = ext30d.windowStart;
          const thirtyDayChange = ext30d.change;
          const thirtyDayChangePercent = ext30d.changePercent;
          const regularThirtyDayChange = reg30d.change;
          const regularThirtyDayChangePercent = reg30d.changePercent;

          // 1W (trailing 7 calendar days) flow-adjusted metrics sliced from the
          // same `history_30d_json` series — zero extra queries.
          const ext1w = snapshot
            ? computeOneWeekMetrics(snapshot.history_30d_json, snapshot.total_value)
            : { change: null, changePercent: null, windowStart: null };
          const reg1w = snapshot
            ? computeOneWeekMetrics(snapshot.history_30d_json, regularTotalValue)
            : { change: null, changePercent: null, windowStart: null };
          const oneWeekChange = ext1w.change;
          const oneWeekChangePercent = ext1w.changePercent;
          const regularOneWeekChange = reg1w.change;
          const regularOneWeekChangePercent = reg1w.changePercent;

          // From ATH, cash flows excluded: the cached history of TWR steps
          // plus today's trade-aware move (ath.ts). During overnight the ATH
          // baseline for the new trading date already includes the 4 p.m.
          // close, so "At Close" folds in 0 rather than double-counting it.
          const ath = athMap[portfolio.id];
          const extAth = snapshot
            ? fromAth(ath, snapshot.day_change, snapshot.day_change_percent)
            : EMPTY_FROM_ATH;
          const regAth = snapshot
            ? fromAth(
                ath,
                hasPriorCloseBasis ? 0 : regularDayChange,
                hasPriorCloseBasis ? 0 : regularDayChangePercent,
              )
            : EMPTY_FROM_ATH;

          if (hideAllValues) {
            return {
              ...portfolio,
              totalValue: null,
              dayChange: null,
              dayChangePercent: null,
              regularTotalValue: null,
              regularDayChange: null,
              regularDayChangePercent: null,
              peakPotentialValue: null,
              thirtyDayChange: null,
              thirtyDayChangePercent: null,
              regularThirtyDayChange: null,
              regularThirtyDayChangePercent: null,
              thirtyDayWindowStart: null,
              oneWeekChange: null,
              oneWeekChangePercent: null,
              regularOneWeekChange: null,
              regularOneWeekChangePercent: null,
              athChange: null,
              athChangePercent: null,
              regularAthChange: null,
              regularAthChangePercent: null,
              dayChangeUnknown: false,
              regularDayChangeUnknown: false,
            };
          }

          if (hideDollarsOnly) {
            // Null the dollar-denominated fields but expose day-change
            // percentages so the LP row can show "+X.XX% today" instead of a
            // blur. The FE detects this branch via (visibility !== 'public'
            // && totalValue === null && allocation_public).
            return {
              ...portfolio,
              totalValue: null,
              dayChange: null,
              dayChangePercent: snapshot?.day_change_percent ?? 0,
              regularTotalValue: null,
              regularDayChange: null,
              regularDayChangePercent: snapshot ? regularDayChangePercent : 0,
              peakPotentialValue: null,
              thirtyDayChange: null,
              thirtyDayChangePercent,
              regularThirtyDayChange: null,
              regularThirtyDayChangePercent,
              thirtyDayWindowStart,
              oneWeekChange: null,
              oneWeekChangePercent,
              regularOneWeekChange: null,
              regularOneWeekChangePercent,
              athChange: null,
              athChangePercent: extAth.changePercent,
              regularAthChange: null,
              regularAthChangePercent: regAth.changePercent,
              dayChangeUnknown,
              regularDayChangeUnknown,
              lastUpdated: snapshot?.updated_at,
            };
          }

          if (snapshot) {
            return {
              ...portfolio,
              totalValue: snapshot.total_value,
              dayChange: snapshot.day_change,
              dayChangePercent: snapshot.day_change_percent,
              regularTotalValue,
              regularDayChange,
              regularDayChangePercent,
              peakPotentialValue,
              thirtyDayChange,
              thirtyDayChangePercent,
              regularThirtyDayChange,
              regularThirtyDayChangePercent,
              thirtyDayWindowStart,
              oneWeekChange,
              oneWeekChangePercent,
              regularOneWeekChange,
              regularOneWeekChangePercent,
              athChange: extAth.change,
              athChangePercent: extAth.changePercent,
              regularAthChange: regAth.change,
              regularAthChangePercent: regAth.changePercent,
              dayChangeUnknown,
              regularDayChangeUnknown,
              ...(isOwner && { topDrivers: computeOwnerTopDrivers(snapshot, hasPriorCloseBasis) }),
              lastUpdated: snapshot.updated_at,
            };
          }

          // No snapshot yet
          return {
            ...portfolio,
            totalValue: 0,
            dayChange: 0,
            dayChangePercent: 0,
            regularTotalValue: 0,
            regularDayChange: 0,
            regularDayChangePercent: 0,
            peakPotentialValue: 0,
            thirtyDayChange: null,
            thirtyDayChangePercent: null,
            regularThirtyDayChange: null,
            regularThirtyDayChangePercent: null,
            thirtyDayWindowStart: null,
            oneWeekChange: null,
            oneWeekChangePercent: null,
            regularOneWeekChange: null,
            regularOneWeekChangePercent: null,
            athChange: null,
            athChangePercent: null,
            regularAthChange: null,
            regularAthChangePercent: null,
            dayChangeUnknown: false,
            regularDayChangeUnknown: false,
          };
        })
      );

      // Total views today across the whole site — a social-proof hook shown
      // beside the movers strip on the landing page. Cheap count query; not
      // cached in Redis so the number stays live (it's a single head+count).
      const viewsToday = await getTodayViewCount();

      console.log(`[TIMING] portfolios.ts GET total: ${Date.now() - requestStart}ms`);
      res.status(200).json({
        portfolios: portfoliosWithSummary,
        count,
        maxPortfolios: MAX_PORTFOLIOS,
        canCreate: count < MAX_PORTFOLIOS,
        movers: computeMarketMovers(portfolios, snapshotMap),
        benchmarks,
        tickerCatalog: buildTickerCatalog(portfolios, snapshotMap),
        viewsToday,
      });
      return;
    }

    if (req.method === 'POST') {
      // Create new portfolio (or preview classification)
      const { id, displayName, password, holdings: holdingsInput, visibility, viewers } = req.body;
      const isPreview = req.query.preview === 'true';

      // Validate holdings input
      if (!holdingsInput) {
        res.status(400).json({ error: 'Holdings data is required' });
        return;
      }

      let classification: ClassificationResult;

      // Check if structured or legacy format
      if (isStructuredInput(holdingsInput)) {
        // New structured format: { tradeable: [...], static: [...] }
        if (holdingsInput.tradeable.length === 0 && holdingsInput.static.length === 0) {
          res.status(400).json({ error: 'At least one holding is required' });
          return;
        }
        classification = await processStructuredInput(holdingsInput);
      } else if (typeof holdingsInput === 'string') {
        // Legacy string format
        const { holdings: parsedHoldings, errors: parseErrors } = parseLegacyHoldingsInput(holdingsInput);
        if (parseErrors.length > 0) {
          res.status(400).json({ error: 'Failed to parse holdings', details: parseErrors });
          return;
        }
        if (parsedHoldings.length === 0) {
          res.status(400).json({ error: 'At least one holding is required' });
          return;
        }
        classification = await classifyLegacyHoldings(parsedHoldings);
      } else {
        res.status(400).json({ error: 'Invalid holdings format' });
        return;
      }

      // Validate against DB constraints before any write.
      classification.errors.push(...validateClassifiedHoldings(classification));

      if (!hasClassifiedHoldings(classification) && classification.errors.length === 0) {
        res.status(400).json({ error: 'At least one nonzero holding is required' });
        return;
      }

      // If preview mode, return the enhanced preview
      if (isPreview) {
        res.status(200).json(buildPreviewResponse(classification));
        return;
      }

      // Check for validation errors
      if (classification.errors.length > 0) {
        res.status(400).json({ error: 'Some holdings are invalid', details: classification.errors });
        return;
      }

      // Full create: validate all fields
      if (!id || typeof id !== 'string') {
        res.status(400).json({ error: 'Portfolio ID is required' });
        return;
      }

      const cleanId = id.toLowerCase().replace(/[^a-z0-9-]/g, '');
      if (cleanId.length < 2 || cleanId.length > 20) {
        res.status(400).json({ error: 'Portfolio ID must be 2-20 characters (letters, numbers, hyphens)' });
        return;
      }

      // Static frontend routes shadow /:portfolioId — an id squatting on one
      // becomes unreachable, so reject them at create time.
      const RESERVED_IDS = ['create', 'analytics', 'compare', 'history'];
      if (RESERVED_IDS.includes(cleanId)) {
        res.status(400).json({ error: 'Portfolio ID is reserved' });
        return;
      }

      // Check if ID already exists
      const existing = await getPortfolio(cleanId);
      if (existing) {
        res.status(400).json({ error: 'Portfolio ID already taken' });
        return;
      }

      // Validate password
      if (!password || typeof password !== 'string' || password.length < 4) {
        res.status(400).json({ error: 'Password must be at least 4 characters' });
        return;
      }

      // Check portfolio limit
      const portfolioCount = await getPortfolioCount();
      if (portfolioCount >= MAX_PORTFOLIOS) {
        res.status(400).json({ error: 'Maximum number of portfolios reached (10)' });
        return;
      }

      // Build database holdings from classification
      const dbHoldings = [];

      for (const holding of classification.tradeable) {
        dbHoldings.push({
          ticker: holding.ticker,
          name: (holding.name || holding.ticker).slice(0, 100),
          shares: holding.shares,
          is_static: false,
          static_value: null,
          instrument_type: holding.instrumentType || 'Other',
          cost_basis: holding.costBasis ?? null,
        });
      }

      for (const holding of classification.static) {
        dbHoldings.push({
          ticker: holding.ticker,
          name: (holding.name || holding.ticker).slice(0, 100),
          shares: 1,
          is_static: true,
          static_value: holding.staticValue ?? null,
          instrument_type: holding.instrumentType || 'Other',
          cost_basis: null,
        });
      }

      // Create portfolio and add holdings
      const validVisibility: Visibility = ['public', 'private', 'selective'].includes(visibility) ? visibility : 'public';
      await createPortfolio(cleanId, password, displayName, validVisibility);
      await setHoldings(cleanId, dbHoldings);
      // Best-effort holdings history — never blocks create (table may not exist in dev)
      await recordHoldingsHistory(cleanId, [], dbHoldings).catch((e) =>
        console.warn('[holdings_history] create record failed:', e)
      );

      // Set viewers if selective visibility
      if (validVisibility === 'selective' && Array.isArray(viewers)) {
        const validViewers = viewers.filter((v: unknown) => typeof v === 'string').map((v: string) => v.toLowerCase());
        await setPortfolioViewers(cleanId, validViewers);
      }

      // Invalidate Redis caches
      await invalidatePortfoliosListCache();
      await incrementPortfolioCount();

      // Refresh snapshot (blocking) so data is ready when user is redirected
      try {
        await refreshPortfolioSnapshot(cleanId);
      } catch (err) {
        console.error(`Failed to refresh snapshot for ${cleanId}:`, err);
        const errorMessage = err instanceof Error ? err.message : String(err);
        await recordSnapshotError(cleanId, errorMessage).catch((recordErr) =>
          console.error(`Failed to record snapshot error for ${cleanId}:`, recordErr)
        );
        // Continue - portfolio is created, snapshot will be retried by cron
      }

      res.status(201).json({
        id: cleanId,
        message: 'Portfolio created successfully',
      });
      return;
    }

    if (req.method === 'PUT') {
      // Update existing portfolio (or preview classification)
      const { id, password, token, holdings: holdingsInput, newPassword } = req.body;
      const isPreview = req.query.preview === 'true';

      if (!id || typeof id !== 'string') {
        res.status(400).json({ error: 'Portfolio ID is required' });
        return;
      }

      // Verify authentication (token or password)
      const { authenticated } = await authenticateRequest(id, token, password);
      if (!authenticated) {
        res.status(401).json({ error: 'Invalid password' });
        return;
      }

      // Validate holdings input
      if (!holdingsInput) {
        res.status(400).json({ error: 'Holdings data is required' });
        return;
      }

      let classification: ClassificationResult;

      // Check if structured or legacy format
      if (isStructuredInput(holdingsInput)) {
        // New structured format
        if (holdingsInput.tradeable.length === 0 && holdingsInput.static.length === 0) {
          res.status(400).json({ error: 'At least one holding is required' });
          return;
        }
        classification = await processStructuredInput(holdingsInput);
      } else if (typeof holdingsInput === 'string') {
        // Legacy string format
        const { holdings: parsedHoldings, errors: parseErrors } = parseLegacyHoldingsInput(holdingsInput);
        if (parseErrors.length > 0) {
          res.status(400).json({ error: 'Failed to parse holdings', details: parseErrors });
          return;
        }
        if (parsedHoldings.length === 0) {
          res.status(400).json({ error: 'At least one holding is required' });
          return;
        }
        classification = await classifyLegacyHoldings(parsedHoldings);
      } else {
        res.status(400).json({ error: 'Invalid holdings format' });
        return;
      }

      // Validate against DB constraints before any write.
      classification.errors.push(...validateClassifiedHoldings(classification));

      if (!hasClassifiedHoldings(classification) && classification.errors.length === 0) {
        res.status(400).json({ error: 'At least one nonzero holding is required' });
        return;
      }

      // If preview mode, return the enhanced preview
      if (isPreview) {
        res.status(200).json(buildPreviewResponse(classification));
        return;
      }

      // Check for validation errors
      if (classification.errors.length > 0) {
        res.status(400).json({ error: 'Some holdings are invalid', details: classification.errors });
        return;
      }

      // Build database holdings from classification
      const dbHoldings = [];

      for (const holding of classification.tradeable) {
        dbHoldings.push({
          ticker: holding.ticker,
          name: (holding.name || holding.ticker).slice(0, 100),
          shares: holding.shares,
          is_static: false,
          static_value: null,
          instrument_type: holding.instrumentType || 'Other',
          cost_basis: holding.costBasis ?? null,
        });
      }

      for (const holding of classification.static) {
        dbHoldings.push({
          ticker: holding.ticker,
          name: (holding.name || holding.ticker).slice(0, 100),
          shares: 1,
          is_static: true,
          static_value: holding.staticValue ?? null,
          instrument_type: holding.instrumentType || 'Other',
          cost_basis: null,
        });
      }

      // Visibility/viewers are owned by api/permissions.ts; this endpoint only
      // changes holdings and (optionally) the password.
      if (newPassword && typeof newPassword === 'string' && newPassword.length >= 4) {
        await updatePortfolioSettings(id, { password_hash: await bcrypt.hash(newPassword, 10) });
        await deleteSessionsForPortfolio(id);
      }

      // Fetch previous holdings for history diff (best-effort)
      const prevHoldings = await getHoldings(id).catch(() => [] as never[]);
      await setHoldings(id, dbHoldings);
      await recordHoldingsHistory(id, prevHoldings, dbHoldings).catch((e) =>
        console.warn('[holdings_history] update record failed:', e)
      );

      // Invalidate Redis caches
      await invalidatePortfoliosListCache();
      await deletePortfolioFromRedis(id); // Will be re-cached on next read

      // Refresh snapshot (blocking) so data is ready when user is redirected
      try {
        await refreshPortfolioSnapshot(id);
      } catch (err) {
        console.error(`Failed to refresh snapshot for ${id}:`, err);
        const errorMessage = err instanceof Error ? err.message : String(err);
        await recordSnapshotError(id, errorMessage).catch((recordErr) =>
          console.error(`Failed to record snapshot error for ${id}:`, recordErr)
        );
        // Continue - portfolio is updated, snapshot will be retried by cron
      }

      res.status(200).json({
        id,
        message: 'Portfolio updated successfully',
      });
      return;
    }

    if (req.method === 'DELETE') {
      // Delete portfolio
      const { id, password, token } = req.body;

      if (!id || typeof id !== 'string') {
        res.status(400).json({ error: 'Portfolio ID is required' });
        return;
      }

      // Verify authentication (token or password)
      const { authenticated } = await authenticateRequest(id, token, password);
      if (!authenticated) {
        res.status(401).json({ error: 'Invalid password' });
        return;
      }

      // Delete snapshot first (before portfolio due to FK constraint)
      await deletePortfolioSnapshot(id);
      await deletePortfolio(id);

      // Invalidate Redis caches
      await invalidatePortfoliosListCache();
      await decrementPortfolioCount();
      await deletePortfolioFromRedis(id);
      await deleteSnapshotFromRedis(id);

      res.status(200).json({
        id,
        message: 'Portfolio deleted successfully',
      });
      return;
    }

    res.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    console.error('Portfolios API error:', error);
    // Translate known Postgres errors into actionable 400s (defense-in-depth;
    // pre-write validation should already catch these).
    const code = (error as { code?: string })?.code;
    if (code === '22001') {
      res.status(400).json({ error: 'A holding name is too long (max 20 characters).' });
      return;
    }
    if (code === '23505' || code === '21000') {
      res.status(400).json({ error: 'Each ticker and static holding name must be unique.' });
      return;
    }
    if (code === '22003') {
      res.status(400).json({ error: 'A shares or value figure is out of range.' });
      return;
    }
    res.status(500).json({ error: 'Internal server error' });
  }
}
