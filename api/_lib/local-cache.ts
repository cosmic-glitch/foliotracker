// VM-side disk cache for the snapshot cron (scripts/refresh-snapshots.ts).
//
// The cron runs as a fresh process every minute, and each full tick used to
// re-download every previous snapshot, 30 days of portfolio_daily_values and
// 35 days of daily_prices from Supabase — ~1.2 MB per tick, which alone blew
// the Free plan's 5 GB/month egress quota (Dec 2026). These tables change
// rarely, and mostly by the cron itself, so it keeps its own copy on disk and
// asks Supabase only for what it can't know:
//
// - Previous snapshots: also written by Vercel after a UI create/edit, so each
//   tick compares `updated_at` (a tiny query) and re-reads only rows that
//   changed elsewhere or are missing.
// - daily_prices: reloaded once per trading date; tickers the copy has never
//   seen (e.g. newly added in the UI) are read on their own; the cron's own
//   upserts (new closes, split re-fetches) write through.
// - portfolio_daily_values: reloaded once per trading date; written only by
//   the cron (recordDailyValues, write-through) and by hand-run backfills,
//   which Anurag accepted don't need to show until the next trading date.
//
// Any read/parse failure just means a cold cache: the tick falls back to the
// full Supabase read and rewrites the file. Nothing here is needed for
// correctness, only for egress. Files live in os.tmpdir() (cleared on reboot)
// unless SNAPSHOT_CACHE_DIR is set.

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CACHE_VERSION = 1;

function cacheDir(): string {
  return process.env.SNAPSHOT_CACHE_DIR || path.join(os.tmpdir(), 'foliotracker-cache');
}

export async function readCacheFile<T>(name: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(path.join(cacheDir(), name), 'utf8');
    const parsed = JSON.parse(raw) as { version?: number; data?: T };
    if (parsed?.version !== CACHE_VERSION || parsed.data == null) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

// Atomic (write temp + rename) so a tick killed mid-write can't leave a
// half-written file for the next one. Best-effort: a failure only costs the
// next tick a full Supabase read.
export async function writeCacheFile<T>(name: string, data: T): Promise<void> {
  try {
    const dir = cacheDir();
    await fs.mkdir(dir, { recursive: true });
    const target = path.join(dir, name);
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ version: CACHE_VERSION, data }));
    await fs.rename(tmp, target);
  } catch (err) {
    console.warn(`[local-cache] could not write ${name}:`, err);
  }
}
