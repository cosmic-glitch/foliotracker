// scripts/refresh-snapshots.ts
// VM-side replacement for the cron-job.org hit on /api/refresh-prices.
// Refreshes every portfolio's snapshot + cleans expired sessions, talking
// directly to Supabase. Lets the Vercel deployment stay on Hobby.
//
// Self-gates so that a plain `* * * * *` crontab produces the right cadence:
// every minute during pre-market / regular / after-hours; every minute
// overnight_bars sampling + every 5 minutes full snapshot refresh during the
// 23/5 overnight session (9 p.m.–4 a.m. ET); every 30 minutes when closed.
//
// Usage:
//   source .env.local && npx tsx scripts/refresh-snapshots.ts
//   source .env.local && npx tsx scripts/refresh-snapshots.ts --force   # bypass gating
//   ... refresh-snapshots.ts --force --ath   # also rebuild today's From ATH cache

import { refreshAllSnapshots, recordDailyValues, sampleOvernightBars } from '../api/_lib/snapshot.js';
import { deleteExpiredSessions } from '../api/_lib/db.js';
import { isLiveMarketSession, isOvernight } from '../api/_lib/cache.js';
import { ensureAthCache } from '../api/_lib/ath-cache.js';

// Full snapshot + Redis writes every 5 minutes overnight keeps Upstash command
// usage low while `sampleOvernightBars` still collects 1-minute chart points.
const OVERNIGHT_SNAPSHOT_INTERVAL_MIN = 5;

function getTickMode(now: Date): 'full' | 'overnight-sample' | 'skip' {
  const minute = now.getUTCMinutes();
  if (isOvernight(now)) {
    return minute % OVERNIGHT_SNAPSHOT_INTERVAL_MIN === 0 ? 'full' : 'overnight-sample';
  }
  if (isLiveMarketSession(now)) return 'full';
  return minute === 0 || minute === 30 ? 'full' : 'skip';
}

async function main(): Promise<void> {
  const force = process.argv.includes('--force');
  const now = new Date();
  const mode = force ? 'full' : getTickMode(now);

  if (mode === 'skip') {
    console.log(`[${now.toISOString()}] off-hours tick, skipping (minute=${now.getUTCMinutes()})`);
    return;
  }

  const started = Date.now();

  if (mode === 'overnight-sample') {
    let sampled = 0;
    await withOneRetry(async () => {
      sampled = await sampleOvernightBars(now);
    });
    console.log(`[${new Date().toISOString()}] overnight sample done (${sampled} tickers in ${Date.now() - started}ms)`);
    return;
  }

  console.log(`[${now.toISOString()}] refresh starting (live=${isLiveMarketSession(now)}, overnight=${isOvernight(now)})`);

  // localCache: the disk copy in api/_lib/snapshot-cache.ts keeps each tick from
  // re-downloading ~1.2 MB of slow-changing rows (Supabase egress quota).
  let written: Awaited<ReturnType<typeof refreshAllSnapshots>> = [];
  await withOneRetry(async () => {
    written = await refreshAllSnapshots({ localCache: true });
    await deleteExpiredSessions();
  });

  console.log(`[${new Date().toISOString()}] refresh done in ${Date.now() - started}ms`);

  // Portfolio History rows for today's close (no-op outside the post-close
  // window). Kept outside the retry so a failure here doesn't redo the
  // refresh, but still exits non-zero so healthchecks alerts — a missed
  // evening is a permanent hole in the history unless re-backfilled.
  try {
    const recorded = await recordDailyValues(now, { snapshots: written, localCache: true });
    if (recorded > 0) console.log(`[${new Date().toISOString()}] recorded daily values for ${recorded} portfolios`);
  } catch (err) {
    console.error('recordDailyValues failed:', err);
    process.exitCode = 1;
  }

  // Landing page From ATH: built once per trading date (a Redis read on every
  // other tick). Best-effort — a failure leaves the figures "—" and the next
  // tick retries, so it doesn't fail the run.
  try {
    const built = await ensureAthCache(now, process.argv.includes('--ath'));
    if (built > 0) console.log(`[${new Date().toISOString()}] built ATH cache for ${built} portfolios`);
  } catch (err) {
    console.warn('ensureAthCache failed:', err);
  }
}

// Supabase's gateway occasionally answers the very first query with a 504
// ("Gateway Timeout") and is fine a second later. One short retry keeps a
// single blip from failing the tick (and paging via healthchecks); a second
// failure is real and still exits non-zero.
const RETRY_DELAY_MS = 5_000;

async function withOneRetry(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    // Supabase rejects with a plain `{ message }` object, not an Error.
    const message = String((err as { message?: unknown } | null)?.message ?? err ?? '');
    console.warn(
      `[${new Date().toISOString()}] refresh failed (${message.slice(0, 120)}); retrying once in ${RETRY_DELAY_MS / 1000}s`,
    );
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    await run();
  }
}

main().catch((err) => {
  console.error('refresh-snapshots failed:', err);
  process.exit(1);
});
