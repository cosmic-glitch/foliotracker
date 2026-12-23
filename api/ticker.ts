import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getTickerChart, type TickerChartRange } from './_lib/yahoo.js';
import { getTickerOvernightBars } from './_lib/db.js';
import {
  createETDate,
  getCurrentTradingSessionRange,
  getRegularCloseTime,
  isOvernight,
} from './_lib/cache.js';
import { stitchTickerOvernightChart } from './_lib/overnight.js';

// Public price history for one ticker, proxied straight from Yahoo on every
// request. No auth: ticker prices are public data, and the caller only learns
// which symbol was asked for. No server-side cache either — this backs a
// click-to-open detail panel, so volume is a handful of calls per visit.
const RANGES: TickerChartRange[] = ['1d', '1mo', '6mo', 'ytd', '1y', '5y', 'max'];

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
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

  const symbol = (req.query.symbol as string | undefined)?.trim().toUpperCase();
  const range = req.query.range as string | undefined;

  if (!symbol || !/^[A-Z0-9.\-^=]{1,20}$/.test(symbol)) {
    res.status(400).json({ error: 'symbol parameter is required' });
    return;
  }
  if (!range || !RANGES.includes(range as TickerChartRange)) {
    res.status(400).json({ error: `range must be one of ${RANGES.join(', ')}` });
    return;
  }

  try {
    const chart = await getTickerChart(symbol, range as TickerChartRange);
    if (!chart) {
      res.status(404).json({ error: 'No price history for symbol' });
      return;
    }

    // Stitch our VM-sampled overnight bars into 1D intraday charts (best-effort;
    // unheld tickers or DB hiccups silently fall back to Yahoo's 4 a.m.–8 p.m.
    // series). Resampled to 5-minute bucket starts to match Yahoo's `5m` bars
    // and useBenchmarkSeries's +5m end-of-bar shift.
    if (range === '1d') {
      try {
        const now = new Date();
        const sessionRange = getCurrentTradingSessionRange(now);
        const overnightRaw = await getTickerOvernightBars(sessionRange.tradingDate, symbol);
        if (overnightRaw.length > 0) {
          const stitched = stitchTickerOvernightChart(
            chart,
            overnightRaw,
            {
              overnightStart: sessionRange.overnightStart,
              preStart: sessionRange.preStart,
              regularStart: createETDate(sessionRange.tradingDate, 9, 30),
              regularEnd: getRegularCloseTime(sessionRange.tradingDate),
              postEnd: sessionRange.end,
            },
            isOvernight(now),
          );
          chart.points = stitched.points;
          chart.previousClose = stitched.previousClose;
          chart.session = stitched.session;
        }
      } catch (err) {
        console.warn(`[ticker] overnight_bars lookup skipped for ${symbol}:`, err);
      }
    }

    // Let the browser/CDN hold a response briefly so range-flipping on the
    // same ticker doesn't hammer Yahoo; still refreshes within a session.
    // Intraday gets a shorter hold so a reopened panel tracks the live tape.
    // s-maxage lets Vercel's edge share it across viewers — every portfolio
    // page polls the same benchmark funds (BENCHMARK_SYMBOLS) each minute while live.
    const ttl = range === '1d' ? 60 : 300;
    res.setHeader('Cache-Control', `public, max-age=${ttl}, s-maxage=${ttl}`);
    res.status(200).json(chart);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ticker chart failed for ${symbol}/${range}:`, error);
    res.status(502).json({ error: 'Failed to fetch price history' });
  }
}
