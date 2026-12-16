export interface Holding {
  ticker: string;
  name: string;
  shares: number;
  currentPrice: number;
  previousClose: number;
  value: number;
  allocation: number;
  dayChange: number;
  dayChangePercent: number;
  // Per-holding 30D figures. Null for tickers that lack historical data yet
  // (brand-new addition) — HoldingsTable renders these as empty cells when
  // the global timeframe is set to 30d. Static holdings: 0/0/null.
  thirtyDayChange: number | null;
  thirtyDayChangePercent: number | null;
  thirtyDayAnchorPrice: number | null;
  // From 52W high (the global '52w' view): the ticker's own distance below its
  // 52-week high — shares × (price − high) and the % — set by usePortfolioData.
  // Null for static holdings and tickers without a 52-week high.
  high52wChange?: number | null;
  high52wChangePercent?: number | null;
  isStatic: boolean;
  instrumentType: string;
  costBasis: number | null;
  profitLoss: number | null;
  profitLossPercent: number | null;
  revenue: number | null;
  earnings: number | null;
  // Trailing P/E (last four reported quarters).
  peRatio: number | null;
  forwardPE: number | null;
  // Forward P/E on next fiscal year's EPS estimate (pure projection), vs
  // forwardPE's ongoing-FY blend of reported quarters + projections.
  forwardPENext: number | null;
  // Forward P/E on the fiscal year after next (FY+2 estimate, thinner
  // analyst coverage).
  forwardPENext2: number | null;
  // Fiscal-year-end date ('YYYY-MM-DD') behind each forward PE; the PE tab
  // labels values with it ("FY Jan 27").
  forwardEPSDate: string | null;
  forwardEPSNextDate: string | null;
  forwardEPSNext2Date: string | null;
  pctTo52WeekHigh: number | null;
  week52High: number | null;
  operatingMargin: number | null;
  revenueGrowth3Y: number | null;
  epsGrowth3Y: number | null;
  // Live market cap (implied shares × current price, computed server-side).
  marketCap: number | null;
  regularMarketPrice: number;
  // The snapshot's extended-hours price, kept even when extended hours are
  // off and currentPrice has been rewritten to the regular close.
  // TickerDetailModal ignores the toggle and always shows this.
  extendedPrice: number;
  // Trade-aware day change (api/_lib/day-flows.ts), present only on lines
  // edited today: value at the previous close of what was held then, money
  // moved in (+) / out (−) by today's edits, and that money weighted by the
  // share of the session it was invested. See holdingDayBase in usePortfolioData.
  dayBaseValue?: number;
  dayFlow?: number;
  dayFlowWeighted?: number;
}

// A line sold out today: still counted in the day change (day-flows.ts).
export interface ClosedTodayLine {
  ticker: string;
  dayBaseValue: number;
  dayFlow: number;
  dayFlowWeighted: number;
  dayChange: number;
}

export interface HistoricalDataPoint {
  date: string;
  value: number;
  // Flow-adjusted 30D fields (api/_lib/thirty-day.ts). Absent on 1D points
  // and snapshots written before actual-history 30D shipped.
  actualValue?: number;
  netFlow?: number;
  flowWeighted?: number;
  cumReturn?: number;
  // User-initiated cash flow excluding stock-split adjustments (omitted when
  // equal to netFlow); drives Deposit/Withdrawal markers on PerformanceChart.
  cashFlow?: number;
}

export interface BenchmarkHistoryPoint {
  date: string;
  percentChange: number;
}

export interface BenchmarkData {
  ticker: string;
  name: string;
  dayChangePercent: number;
}

export type MarketStatus = 'open' | 'pre-market' | 'after-hours' | 'closed';

export interface PortfolioData {
  portfolioId: string;
  displayName: string | null;
  totalValue: number;
  totalDayChange: number;
  totalDayChangePercent: number;
  // The 1D chart's base: what was held at the previous close, plus money moved
  // in/out today (so a deposit doesn't read as a gain on the chart).
  // totalValue − previousCloseValue = totalDayChange.
  previousCloseValue: number;
  // Flow-adjusted 30D headline figures (market P&L in $, TWR in %), built from
  // actual portfolio_daily_values + today's live state. Null while the 30D
  // history is loading or when no prior recorded day exists yet (brand-new
  // portfolio). Mirrors api/portfolios.ts via computeThirtyDayMetrics.
  totalThirtyDayChange: number | null;
  totalThirtyDayChangePercent: number | null;
  // First and last dates ('YYYY-MM-DD') of the active 30D window, so TotalValue
  // can show "since Nov 20" for portfolios with <30 days of recorded history.
  thirtyDayWindowStart?: string | null;
  thirtyDayWindowEnd?: string | null;
  // From 52W high headline, cash flows excluded (api/_lib/high-52w.ts): $ is
  // market P&L since the high, % the TWR drawdown. Null while it loads
  // (fetched only in the '52w' view) or when the server has none yet.
  // high52wDate is null when today is the high; high52wSince is the first
  // recorded day in the window (< 52 weeks back for newer portfolios).
  // high52wValue / high52wLiveValue: the chart's High line and live point,
  // in the same restated dollars as its series.
  totalHigh52wChange?: number | null;
  totalHigh52wChangePercent?: number | null;
  high52wDate?: string | null;
  high52wSince?: string | null;
  high52wValue?: number | null;
  high52wLiveValue?: number | null;
  totalGain: number | null;
  totalGainPercent: number | null;
  holdings: Holding[];
  historicalData: HistoricalDataPoint[];
  benchmarkHistory: BenchmarkHistoryPoint[];
  lastUpdated: Date;
  marketStatus: MarketStatus;
  benchmark: BenchmarkData | null;
  staleTickers: string[];
  // Set when viewing through an `allocation_only` share link OR when the
  // viewer is restricted (private/selective + not the owner) on a portfolio
  // whose owner has `allocation_public = TRUE`. In that mode the API zeroes
  // out all dollar-denominated fields on holdings (value, shares, dayChange,
  // costBasis, profitLoss, week52High, etc.) and the historical series is
  // normalized so the first point is 100.
  viewMode?: 'full' | 'allocation_only';
  // Distinguishes the two paths above so the banner picks the right copy.
  viewSource?: 'share_link' | 'restricted';
  // The owner made the Changes tab owner-only and this viewer isn't the owner.
  // (The owner-only CG switch needs no flag: the API strips cost basis, so
  // the tab's own hasCostBasis check hides it.)
  changesHidden?: boolean;
  // Lets the Share dialog say whether the plain URL hides dollar values.
  visibility?: 'public' | 'private' | 'selective';
}

export interface HoldingConfig {
  ticker: string;
  name: string;
  shares: number;
  isStatic: boolean;
  staticValue?: number;
}

export interface TradeableHoldingInput {
  ticker: string;
  shares: number;
  costBasisPerShare?: number;
}

export interface StaticHoldingInput {
  name: string;
  value: number;
}

export interface HoldingsInput {
  tradeable: TradeableHoldingInput[];
  static: StaticHoldingInput[];
}
