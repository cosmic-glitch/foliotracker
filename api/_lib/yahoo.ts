// Retry configuration
const MAX_RETRIES = 3;
const INITIAL_RETRY_DELAY_MS = 1000;

// Retry helper with exponential backoff
async function withRetry<T>(
  fn: () => Promise<T>,
  retries: number = MAX_RETRIES,
  delay: number = INITIAL_RETRY_DELAY_MS
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (retries === 0) {
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    return withRetry(fn, retries - 1, delay * 2);
  }
}

// Normalized quote interface
export interface Quote {
  currentPrice: number;
  previousClose: number;
  changePercent: number;
  // Split-adjusted 52-week high from Yahoo. Preferred over the
  // companiesmarketcap.org value since Yahoo reliably adjusts for stock splits.
  fiftyTwoWeekHigh: number | null;
  // Epoch ms of Yahoo's last regular-market price update (meta.regularMarketTime).
  // For once-daily instruments (mutual fund / money-market NAV) this is the last
  // NAV publish time; the snapshot layer uses it to detect a stale prior-session
  // day change after a new session opens. null when Yahoo omits it.
  regularMarketTime: number | null;
}

export interface SymbolInfo {
  name: string;
  instrumentType: string;
}

// Map Yahoo Finance instrumentType to our instrument types
function mapYahooQuoteType(instrumentType: string | undefined, name: string): string {
  const nameLower = name.toLowerCase();

  // Check for money market funds first (by instrumentType or name starting with "cash")
  if (instrumentType === 'MONEYMARKET' || nameLower.startsWith('cash')) {
    return 'Money Market';
  }

  // Yahoo's chart endpoint occasionally reports an ETF as "EQUITY" (seen with
  // SPYM, "State Street SPDR Portfolio S&P 500 ETF"). When the fund's own name
  // carries a standalone "ETF" token, trust that over the mislabeled quote type.
  // Word-boundary match so substrings like "Netflix" (n-ETF-lix) don't trip it.
  if (/\betf\b/i.test(name)) {
    return 'ETF';
  }

  switch (instrumentType) {
    case 'EQUITY':
      return 'Common Stock';
    case 'ETF':
      return 'ETF';
    case 'MUTUALFUND':
      return 'Mutual Fund';
    case 'CRYPTOCURRENCY':
      return 'Crypto';
    default:
      return 'Other';
  }
}

// Yahoo Finance symbol info (better coverage for mutual funds)
async function getYahooSymbolInfo(symbol: string): Promise<SymbolInfo | null> {
  try {
    const response = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1d`,
      { headers: { 'User-Agent': 'Mozilla/5.0' } }
    );

    if (!response.ok) return null;

    const data = await response.json();
    const meta = data.chart?.result?.[0]?.meta;

    if (!meta) return null;

    const name = meta.longName || meta.shortName || symbol;
    const instrumentType = meta.instrumentType;

    return {
      name,
      instrumentType: mapYahooQuoteType(instrumentType, name),
    };
  } catch {
    return null;
  }
}

// Yahoo Finance quote (faster, no API key required)
async function getYahooQuote(symbol: string): Promise<Quote | null> {
  try {
    return await withRetry(async () => {
      const response = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1d`,
        { headers: { 'User-Agent': 'Mozilla/5.0' } }
      );

      if (!response.ok) {
        if (response.status === 429 || response.status >= 500) {
          throw new Error(`Yahoo API error ${response.status} (will retry)`);
        }
        const ts = new Date().toISOString();
        console.error(`[${ts}] Yahoo API error - Symbol: ${symbol}, Status: ${response.status}`);
        return null;
      }

      const data = await response.json();
      const meta = data.chart?.result?.[0]?.meta;

      if (!meta?.regularMarketPrice) {
        const ts = new Date().toISOString();
        console.warn(`[${ts}] No Yahoo data for symbol: ${symbol}`);
        return null;
      }

      const currentPrice = meta.regularMarketPrice;
      const previousClose = meta.chartPreviousClose ?? currentPrice;
      const changePercent = previousClose > 0
        ? ((currentPrice - previousClose) / previousClose) * 100
        : 0;
      const rawFiftyTwoWeekHigh = meta.fiftyTwoWeekHigh;
      const fiftyTwoWeekHigh =
        typeof rawFiftyTwoWeekHigh === 'number' && rawFiftyTwoWeekHigh > 0
          ? rawFiftyTwoWeekHigh
          : null;
      const rawRegularMarketTime = meta.regularMarketTime;
      const regularMarketTime =
        typeof rawRegularMarketTime === 'number' && rawRegularMarketTime > 0
          ? rawRegularMarketTime * 1000
          : null;

      return { currentPrice, previousClose, changePercent, fiftyTwoWeekHigh, regularMarketTime };
    });
  } catch (error) {
    const ts = new Date().toISOString();
    console.error(`[${ts}] Error fetching Yahoo quote for ${symbol}:`, error);
    return null;
  }
}

export async function getQuote(symbol: string): Promise<Quote | null> {
  return getYahooQuote(symbol);
}

export async function getMultipleQuotes(
  symbols: string[]
): Promise<Map<string, Quote>> {
  const results = new Map<string, Quote>();

  if (symbols.length === 0) {
    return results;
  }

  // Fetch each symbol in parallel using Yahoo Finance
  const fetchPromises = symbols.map(async (symbol) => {
    const quote = await getQuote(symbol);
    if (quote) {
      return { symbol, quote };
    }
    return null;
  });

  const responses = await Promise.all(fetchPromises);

  for (const response of responses) {
    if (response) {
      results.set(response.symbol, response.quote);
    }
  }

  return results;
}

export async function getSymbolInfo(symbol: string): Promise<SymbolInfo | null> {
  return await getYahooSymbolInfo(symbol);
}

// Legacy function for backwards compatibility
export async function getCompanyName(symbol: string): Promise<string | null> {
  const info = await getSymbolInfo(symbol);
  return info?.name || null;
}

export interface NewsArticle {
  title: string;
  publisher: string;
  link: string;
  publishedAt: Date;
  // Tickers Yahoo tagged the article with; the first is usually its main subject.
  relatedTickers: string[];
}

// Yahoo's search endpoint doubles as a per-ticker news feed, newest first, each
// item with a publish time. Quality is mixed (wire stories beside opinion pieces
// and listicles, plus articles that only mention the ticker), so callers filter.
export async function getTickerNews(ticker: string, count = 25): Promise<NewsArticle[]> {
  return withRetry(async () => {
    const response = await fetch(
      `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(ticker)}&newsCount=${count}&quotesCount=0&listsCount=0`,
      { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10_000) }
    );

    if (!response.ok) {
      if (response.status === 429 || response.status >= 500) {
        throw new Error(`Yahoo API error ${response.status} (will retry)`);
      }
      console.error(`Yahoo news API error for ${ticker}: ${response.status}`);
      return [];
    }

    const data = await response.json();
    return (data.news ?? []).map((item: {
      title?: string;
      publisher?: string;
      link?: string;
      providerPublishTime?: number;
      relatedTickers?: string[];
    }) => ({
      title: item.title || 'No title',
      publisher: item.publisher || 'Unknown',
      link: item.link || '',
      publishedAt: new Date((item.providerPublishTime || 0) * 1000),
      relatedTickers: item.relatedTickers || [],
    }));
  });
}

// Historical data functions
export async function getHistoricalData(
  symbol: string,
  from: Date,
  to: Date,
  interval: '1d' | '1m' = '1d',
  includePrePost = false
): Promise<{ date: string; close: number }[]> {
  try {
    return await withRetry(async () => {
      if (interval === '1m') {
        // Use Yahoo Finance for intraday (free, no API key needed)
        const period1 = Math.floor(from.getTime() / 1000);
        const period2 = Math.floor(to.getTime() / 1000);
        const prePostParam = includePrePost ? '&includePrePost=true' : '';
        const yahooUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${period1}&period2=${period2}&interval=1m${prePostParam}`;

        const response = await fetch(yahooUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
        });

        if (!response.ok) {
          if (response.status === 429 || response.status >= 500) {
            throw new Error(`Yahoo Finance intraday API error ${response.status} (will retry)`);
          }
          const ts = new Date().toISOString();
          console.error(`[${ts}] Yahoo Finance intraday API error - Symbol: ${symbol}, Status: ${response.status}`);
          return [];
        }

        const data = await response.json();
        const result = data.chart?.result?.[0];

        if (!result?.timestamp || !result?.indicators?.quote?.[0]?.close) {
          const ts = new Date().toISOString();
          console.warn(`[${ts}] No Yahoo Finance intraday data for symbol: ${symbol}`);
          return [];
        }

        const timestamps = result.timestamp;
        const closes = result.indicators.quote[0].close;

        const historicalData: { date: string; close: number }[] = [];
        for (let i = 0; i < timestamps.length; i++) {
          if (closes[i] !== null) {
            historicalData.push({
              date: new Date(timestamps[i] * 1000).toISOString(),
              close: closes[i],
            });
          }
        }

        return historicalData;
      } else {
        // Daily historical - use Yahoo Finance
        const period1 = Math.floor(from.getTime() / 1000);
        const period2 = Math.floor(to.getTime() / 1000);
        const yahooUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${period1}&period2=${period2}&interval=1d`;

        const response = await fetch(yahooUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
        });

        if (!response.ok) {
          if (response.status === 429 || response.status >= 500) {
            throw new Error(`Yahoo Finance daily API error ${response.status} (will retry)`);
          }
          const timestamp = new Date().toISOString();
          console.error(`[${timestamp}] Yahoo Finance daily API error - Symbol: ${symbol}, Status: ${response.status}`);
          return [];
        }

        const data = await response.json();
        const result = data.chart?.result?.[0];

        if (!result?.timestamp || !result?.indicators?.quote?.[0]?.close) {
          const timestamp = new Date().toISOString();
          console.warn(`[${timestamp}] No Yahoo Finance daily data for ${symbol}`);
          return [];
        }

        const timestamps = result.timestamp;
        const closes = result.indicators.quote[0].close;

        const historicalData: { date: string; close: number }[] = [];
        for (let i = 0; i < timestamps.length; i++) {
          if (closes[i] !== null) {
            // Format date as YYYY-MM-DD for daily data
            const dateObj = new Date(timestamps[i] * 1000);
            const dateStr = dateObj.toISOString().split('T')[0];
            historicalData.push({
              date: dateStr,
              close: closes[i],
            });
          }
        }

        return historicalData;
      }
    });
  } catch (error) {
    const ts = new Date().toISOString();
    console.error(`[${ts}] Error fetching historical data for ${symbol}:`, error);
    return [];
  }
}

// Price series for the per-holding detail panel. Uses Yahoo's named `range`
// presets rather than period1/period2 so the interval matches the span
// (5-minute bars for 1D, daily up to 1Y, weekly for 5Y, monthly for max) and
// the payload stays a few hundred points. Fetched on demand per click — no
// Redis/DB caching; React Query dedupes repeats within a session.
//
// `range=1d` is the latest session — today's so far while the market is
// open, the last completed one otherwise (same convention as the day-change
// quote) — and always includes the pre-market and after-hours bars
// (`includePrePost`). The detail panel shows extended hours unconditionally,
// independent of the app's Extended Hours setting (that setting governs
// whether portfolio *values* include extended prints, not what the tape looks
// like).
// Its points carry a full ISO timestamp rather than a calendar date, and the
// response adds the pre/regular/post session bounds and previous close so the
// UI can pin the x-axis to the whole 4 a.m.–8 p.m. span, tint the sessions,
// and draw the day-change baseline.
export type TickerChartRange = '1d' | '1mo' | '6mo' | 'ytd' | '1y' | '5y' | 'max';

const TICKER_CHART_INTERVAL: Record<TickerChartRange, '5m' | '1d' | '1wk' | '1mo'> = {
  '1d': '5m',
  '1mo': '1d',
  '6mo': '1d',
  ytd: '1d',
  '1y': '1d',
  '5y': '1wk',
  max: '1mo',
};

export interface TickerChart {
  symbol: string;
  range: TickerChartRange;
  name: string | null;
  currency: string | null;
  // YYYY-MM-DD (daily and coarser) or full ISO timestamp (intraday).
  points: { date: string; close: number }[];
  // Intraday only; null for the daily+ ranges. `start`/`end` bound the
  // regular session; `preStart`/`postEnd` the extended one (Yahoo reports
  // them equal to the regular bounds for instruments with no extended tape);
  // `overnightStart` is added by api/ticker.ts when sampled overnight bars are
  // prepended. `regularMarketPrice` carries the latest regular-session print
  // so api/ticker.ts can anchor overnight moves to the prior 4 p.m. close.
  previousClose: number | null;
  regularMarketPrice?: number | null;
  session: { overnightStart?: string; preStart: string; start: string; end: string; postEnd: string } | null;
}

export async function getTickerChart(
  symbol: string,
  range: TickerChartRange
): Promise<TickerChart | null> {
  const interval = TICKER_CHART_INTERVAL[range];
  const intraday = range === '1d';
  return withRetry(async () => {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}${intraday ? '&includePrePost=true' : ''}`;
    const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });

    if (!response.ok) {
      if (response.status === 429 || response.status >= 500) {
        throw new Error(`Yahoo Finance chart API error ${response.status} (will retry)`);
      }
      return null;
    }

    const data = await response.json();
    const result = data.chart?.result?.[0];
    if (!result?.timestamp || !result?.indicators?.quote?.[0]?.close) {
      return null;
    }

    const timestamps: number[] = result.timestamp;
    const closes: (number | null)[] = result.indicators.quote[0].close;
    const points: { date: string; close: number }[] = [];
    for (let i = 0; i < timestamps.length; i++) {
      const close = closes[i];
      if (close === null || close === undefined) continue;
      // Yahoo stamps bars at the session open (13:30 UTC for NYSE), so the
      // UTC calendar date equals the ET trading date — same convention as
      // getHistoricalData above.
      // 4 dp keeps sub-dollar early history (NVDA's 1999 $0.0457) intact
      // without shipping float noise like 211.94000244140625.
      const iso = new Date(timestamps[i] * 1000).toISOString();
      points.push({ date: intraday ? iso : iso.split('T')[0], close: Math.round(close * 10_000) / 10_000 });
    }

    const meta = result.meta ?? {};
    const periods = meta.currentTradingPeriod ?? {};
    const regular = periods.regular;
    const isoAt = (secs: number) => new Date(secs * 1000).toISOString();
    let session: TickerChart['session'] = null;
    if (intraday && typeof regular?.start === 'number' && typeof regular?.end === 'number') {
      session = {
        preStart: isoAt(typeof periods.pre?.start === 'number' ? periods.pre.start : regular.start),
        start: isoAt(regular.start),
        end: isoAt(regular.end),
        postEnd: isoAt(typeof periods.post?.end === 'number' ? periods.post.end : regular.end),
      };
    }
    const previousClose = intraday && typeof meta.chartPreviousClose === 'number' ? meta.chartPreviousClose : null;
    const regularMarketPrice =
      intraday && typeof meta.regularMarketPrice === 'number' && meta.regularMarketPrice > 0
        ? meta.regularMarketPrice
        : null;
    return {
      symbol: meta.symbol ?? symbol,
      range,
      name: meta.longName ?? meta.shortName ?? null,
      currency: meta.currency ?? null,
      points,
      previousClose,
      regularMarketPrice,
      session,
    };
  });
}
