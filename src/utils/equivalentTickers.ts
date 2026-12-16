import type { Holding } from '../types/portfolio';

// Equivalent ticker pairs - tickers that represent the same underlying asset
// and should be consolidated in display views
const EQUIVALENT_TICKERS: string[][] = [['GOOG', 'GOOGL']];

// Build a map from each ticker to its canonical group
const tickerToGroup = new Map<string, string[]>();
for (const group of EQUIVALENT_TICKERS) {
  for (const ticker of group) {
    tickerToGroup.set(ticker, group);
  }
}

/**
 * Canonical ticker for cross-portfolio matching. consolidateHoldings only
 * merges within one portfolio, so a GOOGL-only portfolio still reports GOOGL —
 * map through this before comparing tickers across portfolios.
 */
export function canonicalTicker(ticker: string): string {
  return tickerToGroup.get(ticker)?.[0] ?? ticker;
}

/**
 * Consolidates holdings that represent equivalent tickers (e.g., GOOG/GOOGL)
 * into a single combined holding for display purposes.
 */
export function consolidateHoldings(holdings: Holding[]): Holding[] {
  // Track which holdings have been merged
  const processed = new Set<string>();
  const result: Holding[] = [];

  for (const holding of holdings) {
    if (processed.has(holding.ticker)) {
      continue;
    }

    const group = tickerToGroup.get(holding.ticker);
    if (!group) {
      // Not part of any equivalent group, include as-is
      result.push(holding);
      continue;
    }

    // Find all holdings in this equivalent group
    const groupHoldings = holdings.filter((h) => group.includes(h.ticker));

    if (groupHoldings.length === 1) {
      // Only one holding from this group, no merging needed
      result.push(holding);
      processed.add(holding.ticker);
      continue;
    }

    // Mark all tickers in this group as processed
    for (const h of groupHoldings) {
      processed.add(h.ticker);
    }

    // Merge the holdings
    result.push(mergeHoldings(groupHoldings, group));
  }

  // Non-static holdings first, then static; within each group sort by value descending
  return result.sort((a, b) => {
    if (a.isStatic !== b.isStatic) return a.isStatic ? 1 : -1;
    return b.value - a.value;
  });
}

/**
 * Merges multiple equivalent holdings into a single holding.
 */
function mergeHoldings(holdings: Holding[], group: string[]): Holding {
  const first = holdings[0];

  // Sum values
  const shares = holdings.reduce((sum, h) => sum + h.shares, 0);
  const value = holdings.reduce((sum, h) => sum + h.value, 0);
  const dayChange = holdings.reduce((sum, h) => sum + h.dayChange, 0);
  const allocation = holdings.reduce((sum, h) => sum + h.allocation, 0);

  // Value-weighted average for percentages
  const totalValue = holdings.reduce((sum, h) => sum + h.value, 0);
  const dayChangePercent =
    totalValue > 0
      ? holdings.reduce((sum, h) => sum + h.dayChangePercent * h.value, 0) / totalValue
      : 0;

  // 30D: sum the dollar deltas when every holding has data; value-weight the
  // percent the same way. Same "all-or-nothing" rule as costBasis below — if
  // any equivalent lacks 30D (brand-new ticker), the merged figure is null.
  const allHaveThirtyDay = holdings.every(
    (h) => h.thirtyDayChange !== null && h.thirtyDayChangePercent !== null,
  );
  const thirtyDayChange = allHaveThirtyDay
    ? holdings.reduce((sum, h) => sum + (h.thirtyDayChange ?? 0), 0)
    : null;
  const thirtyDayChangePercent = allHaveThirtyDay && totalValue > 0
    ? holdings.reduce((sum, h) => sum + (h.thirtyDayChangePercent ?? 0) * h.value, 0) / totalValue
    : null;

  // From 52W high: same all-or-nothing merge as 30D.
  const allHaveHigh52w = holdings.every(
    (h) => h.high52wChange != null && h.high52wChangePercent != null,
  );
  const high52wChange = allHaveHigh52w
    ? holdings.reduce((sum, h) => sum + (h.high52wChange ?? 0), 0)
    : null;
  const high52wChangePercent = allHaveHigh52w && totalValue > 0
    ? holdings.reduce((sum, h) => sum + (h.high52wChangePercent ?? 0) * h.value, 0) / totalValue
    : null;

  // Cost basis and profit/loss - sum if all non-null
  const allHaveCostBasis = holdings.every((h) => h.costBasis !== null);
  const costBasis = allHaveCostBasis
    ? holdings.reduce((sum, h) => sum + (h.costBasis ?? 0), 0)
    : null;

  const allHaveProfitLoss = holdings.every((h) => h.profitLoss !== null);
  const profitLoss = allHaveProfitLoss
    ? holdings.reduce((sum, h) => sum + (h.profitLoss ?? 0), 0)
    : null;

  // Calculate profit/loss percent from cost basis if available
  let profitLossPercent: number | null = null;
  if (costBasis !== null && costBasis > 0 && profitLoss !== null) {
    profitLossPercent = (profitLoss / costBasis) * 100;
  }

  // Use the first ticker in the group as the canonical display name
  const canonicalTicker = group[0];

  return {
    ticker: canonicalTicker,
    name: first.name,
    shares,
    currentPrice: first.currentPrice,
    previousClose: first.previousClose,
    value,
    allocation,
    dayChange,
    dayChangePercent,
    thirtyDayChange,
    thirtyDayChangePercent,
    high52wChange,
    high52wChangePercent,
    // Merged anchor isn't well-defined for mixed-anchor groups. The hook's
    // regular-hours recompute runs on the un-consolidated holdings list
    // upstream, so this field isn't consumed downstream of consolidation.
    thirtyDayAnchorPrice: null,
    isStatic: first.isStatic,
    instrumentType: first.instrumentType,
    costBasis,
    profitLoss,
    profitLossPercent,
    revenue: first.revenue,
    earnings: first.earnings,
    peRatio: first.peRatio,
    forwardPE: first.forwardPE,
    forwardPENext: first.forwardPENext,
    forwardPENext2: first.forwardPENext2,
    forwardEPSDate: first.forwardEPSDate,
    forwardEPSNextDate: first.forwardEPSNextDate,
    forwardEPSNext2Date: first.forwardEPSNext2Date,
    pctTo52WeekHigh: first.pctTo52WeekHigh,
    week52High: first.week52High,
    operatingMargin: first.operatingMargin,
    revenueGrowth3Y: first.revenueGrowth3Y,
    epsGrowth3Y: first.epsGrowth3Y,
    marketCap: first.marketCap,
    regularMarketPrice: first.regularMarketPrice,
    extendedPrice: first.extendedPrice,
  };
}
