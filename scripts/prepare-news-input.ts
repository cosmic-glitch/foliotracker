#!/usr/bin/env npx tsx
/**
 * Emits two JSON files used by the daily Claude news-generator session:
 *
 *   scripts/news-output/tickers.json
 *     Unique single-stock tickers across ALL portfolios (Common Stock, ADR).
 *
 *   scripts/news-output/etf-tickers.json
 *     ETF / Mutual Fund tickers from a single pilot portfolio (currently
 *     `baxter`). Generation cost is the gate — once the ETF prompt is
 *     trusted, lift this filter to all portfolios.
 *
 * Each entry carries an `already_generated_today` flag so the generator can
 * skip tickers whose summary for today is already cached.
 *
 *   scripts/news-output/leads/<TICKER>.json  (stocks still pending today)
 *     Headlines from the last 7 days with feed-supplied publish dates
 *     (Yahoo Finance + Google News RSS). See fetchLeads.
 *
 * Usage:
 *   source .env.local && npx tsx scripts/prepare-news-input.ts
 *     [--stocks-out scripts/news-output/tickers.json]
 *     [--etfs-out scripts/news-output/etf-tickers.json]
 */

import fs from 'fs';
import path from 'path';
import { supabase } from '../api/_lib/db.js';
import { getTickerNews } from '../api/_lib/yahoo.js';

const STOCK_INSTRUMENT_TYPES = ['Common Stock', 'American Depositary Receipt'];
const ETF_INSTRUMENT_TYPES = ['ETF', 'Mutual Fund'];

// Pilot gate: only this portfolio's ETFs/MFs get news generated for now.
const ETF_NEWS_PILOT_PORTFOLIO_IDS = ['baxter'];

interface TickerInput {
  ticker: string;
  name: string;
  already_generated_today: boolean;
}

function parseArgs(): { stocksOut: string; etfsOut: string } {
  const args = process.argv.slice(2);
  const defaults = {
    stocksOut: 'scripts/news-output/tickers.json',
    etfsOut: 'scripts/news-output/etf-tickers.json',
  };
  let stocksOut = defaults.stocksOut;
  let etfsOut = defaults.etfsOut;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--stocks-out' && args[i + 1]) {
      stocksOut = args[++i];
    } else if (args[i] === '--etfs-out' && args[i + 1]) {
      etfsOut = args[++i];
    }
  }
  return { stocksOut, etfsOut };
}

async function buildInputs(
  instrumentTypes: string[],
  portfolioIds: string[] | null
): Promise<TickerInput[]> {
  let query = supabase
    .from('holdings')
    .select('ticker, name, instrument_type, is_static, portfolio_id')
    .in('instrument_type', instrumentTypes)
    .eq('is_static', false);

  if (portfolioIds !== null) {
    query = query.in('portfolio_id', portfolioIds);
  }

  const { data: holdings, error: hErr } = await query;
  if (hErr) {
    throw new Error(`Failed to read holdings: ${hErr.message}`);
  }

  const tickerMap = new Map<string, string>();
  for (const h of holdings || []) {
    const t = (h.ticker || '').toUpperCase();
    if (!t) continue;
    if (!tickerMap.has(t)) {
      tickerMap.set(t, h.name || t);
    }
  }

  const tickers = Array.from(tickerMap.keys()).sort();
  if (tickers.length === 0) return [];

  const today = new Date().toISOString().split('T')[0];
  const { data: existing, error: eErr } = await supabase
    .from('ticker_news_summaries')
    .select('ticker')
    .in('ticker', tickers)
    .eq('summary_date', today);

  if (eErr) {
    throw new Error(`Failed to read existing summaries: ${eErr.message}`);
  }

  const doneToday = new Set<string>((existing || []).map((r) => r.ticker));

  return tickers.map((t) => ({
    ticker: t,
    name: tickerMap.get(t)!,
    already_generated_today: doneToday.has(t),
  }));
}

// Dated leads per stock. WebSearch alone stopped finding datable news in late
// Nov 2026: generic "AAPL stock news" queries return quote pages and year-old
// articles with no dates, so the session either wrote "No material news" for
// every ticker or gave up. Same fix as prepare-pulse-input.ts: hand the model
// headlines whose dates come from the feed, so it researches from real,
// in-window candidates. Google News covers the wires and company newsrooms;
// Yahoo adds direct links. Best-effort: a failed feed just yields fewer leads.
const LEAD_WINDOW_DAYS = 7;
const GOOGLE_LEADS_MAX = 25;
const YAHOO_LEADS_MAX = 15;
const LEAD_FETCH_DELAY_MS = 300;

interface Lead {
  date: string; // YYYY-MM-DD (UTC), from the feed's publish time
  title: string;
  publisher: string;
  url: string;
  via: 'google-news' | 'yahoo';
}

// "The Kraft Heinz Company" -> "Kraft Heinz"; "Amazon.com, Inc." -> "Amazon.com".
function shortName(name: string): string {
  const suffix = /,?\s+(?:inc|incorporated|corporation|corp|company|co|limited|ltd|plc|group|holdings|n\.v|s\.a)\.?$/i;
  let s = name.replace(/^the\s+/i, '').trim();
  while (suffix.test(s)) s = s.replace(suffix, '').trim();
  return s || name;
}

function decodeEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&')
    .trim();
}

async function fetchGoogleNewsLeads(query: string, since: Date): Promise<Lead[]> {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(`${query} when:${LEAD_WINDOW_DAYS}d`)}&hl=en-US&gl=US&ceid=US:en`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Google News RSS ${res.status}`);
  const xml = await res.text();
  const leads: Lead[] = [];
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const tag = (t: string) => decodeEntities(item.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`))?.[1] ?? '');
    const published = new Date(tag('pubDate'));
    if (isNaN(published.getTime()) || published < since) continue;
    const publisher = tag('source');
    let title = tag('title');
    if (publisher && title.endsWith(` - ${publisher}`)) title = title.slice(0, -(publisher.length + 3));
    leads.push({ date: published.toISOString().slice(0, 10), title, publisher, url: tag('link'), via: 'google-news' });
    if (leads.length >= GOOGLE_LEADS_MAX) break;
  }
  return leads;
}

async function fetchYahooLeads(ticker: string, since: Date): Promise<Lead[]> {
  return (await getTickerNews(ticker))
    .filter((a) => a.publishedAt >= since && a.relatedTickers.includes(ticker))
    .slice(0, YAHOO_LEADS_MAX)
    .map((a) => ({
      date: a.publishedAt.toISOString().slice(0, 10),
      title: a.title,
      publisher: a.publisher,
      url: a.link,
      via: 'yahoo' as const,
    }));
}

async function fetchLeads(ticker: string, name: string, since: Date): Promise<Lead[]> {
  const settled = await Promise.allSettled([
    fetchGoogleNewsLeads(`"${shortName(name)}"`, since),
    fetchYahooLeads(ticker, since),
  ]);
  const leads: Lead[] = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') leads.push(...r.value);
    else console.error(`prepare-news-input: leads for ${ticker}: ${r.reason instanceof Error ? r.reason.message : r.reason}`);
  }
  const seen = new Set<string>();
  return leads
    .filter((l) => {
      const key = l.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.date.localeCompare(a.date));
}

async function writeLeads(dir: string, rows: TickerInput[]): Promise<number[]> {
  fs.mkdirSync(dir, { recursive: true });
  // Window start: 00:00 UTC six days ago, i.e. today plus the previous 6 days.
  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  since.setUTCDate(since.getUTCDate() - (LEAD_WINDOW_DAYS - 1));
  const counts: number[] = [];
  for (const row of rows.filter((r) => !r.already_generated_today)) {
    const leads = await fetchLeads(row.ticker, row.name, since);
    fs.writeFileSync(path.join(dir, `${row.ticker}.json`), JSON.stringify(leads, null, 2) + '\n');
    counts.push(leads.length);
    await new Promise((r) => setTimeout(r, LEAD_FETCH_DELAY_MS));
  }
  return counts;
}

function writeOutput(filePath: string, rows: TickerInput[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(rows, null, 2) + '\n');
}

async function main() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    console.error('Error: SUPABASE_URL and SUPABASE_SERVICE_KEY must be set');
    console.error('Run: source .env.local');
    process.exit(1);
  }

  const { stocksOut, etfsOut } = parseArgs();

  const stocks = await buildInputs(STOCK_INSTRUMENT_TYPES, null);
  writeOutput(stocksOut, stocks);

  const etfs = await buildInputs(ETF_INSTRUMENT_TYPES, ETF_NEWS_PILOT_PORTFOLIO_IDS);
  writeOutput(etfsOut, etfs);

  const leadCounts = await writeLeads(path.join(path.dirname(stocksOut), 'leads'), stocks);

  const pending = (rows: TickerInput[]) => rows.filter((r) => !r.already_generated_today).length;
  console.error(
    `prepare-news-input: stocks=${stocks.length} (${pending(stocks)} pending), ` +
      `etfs=${etfs.length} (${pending(etfs)} pending) — pilot portfolios: ${ETF_NEWS_PILOT_PORTFOLIO_IDS.join(',')}; ` +
      `stock leads: ${leadCounts.reduce((a, b) => a + b, 0)} across ${leadCounts.length} tickers ` +
      `(${leadCounts.filter((n) => n === 0).length} with none)`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
