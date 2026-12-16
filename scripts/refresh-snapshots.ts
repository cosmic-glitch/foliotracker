// scripts/refresh-snapshots.ts
// VM-side replacement for the cron-job.org hit on /api/refresh-prices.
// Refreshes every portfolio's snapshot + cleans expired sessions, talking
// directly to Supabase. Lets the Vercel deployment stay on Hobby.
//
// Self-gates so that a plain `* * * * *` crontab produces the same cadence as
// the old external cron: every minute during live US sessions, every 30
// minutes otherwise.
//
// Usage:
//   source .env.local && npx tsx scripts/refresh-snapshots.ts
//   source .env.local && npx tsx scripts/refresh-snapshots.ts --force   # bypass gating
//   ... refresh-snapshots.ts --force --high52w   # also rebuild today's From-52W-high cache

import { refreshAllSnapshots, recordDailyValues } from '../api/_lib/snapshot.js';
import { deleteExpiredSessions } from '../api/_lib/db.js';
import { isLiveMarketSession } from '../api/_lib/cache.js';
import { ensureHigh52wCache } from '../api/_lib/high-52w-cache.js';

function shouldRunNow(now: Date): boolean {
  if (isLiveMarketSession(now)) return true;
  const minute = now.getUTCMinutes();
  return minute === 0 || minute === 30;
}

async function main(): Promise<void> {
  const force = process.argv.includes('--force');
  const now = new Date();

  if (!force && !shouldRunNow(now)) {
    console.log(`[${now.toISOString()}] off-hours tick, skipping (minute=${now.getUTCMinutes()})`);
    return;
  }

  const started = Date.now();
  console.log(`[${now.toISOString()}] refresh starting (live=${isLiveMarketSession(now)})`);

  await withOneRetry(async () => {
    await refreshAllSnapshots();
    await deleteExpiredSessions();
  });

  console.log(`[${new Date().toISOString()}] refresh done in ${Date.now() - started}ms`);

  // Portfolio History rows for today's close (no-op outside the post-close
  // window). Kept outside the retry so a failure here doesn't redo the
  // refresh, but still exits non-zero so healthchecks alerts — a missed
  // evening is a permanent hole in the history unless re-backfilled.
  try {
    const recorded = await recordDailyValues(now);
    if (recorded > 0) console.log(`[${new Date().toISOString()}] recorded daily values for ${recorded} portfolios`);
  } catch (err) {
    console.error('recordDailyValues failed:', err);
    process.exitCode = 1;
  }

  // From 52W high: built once per trading date (a Redis read on every other
  // tick). Best-effort — a failure leaves the landing figures "—" and the next
  // tick retries, so it doesn't fail the run.
  try {
    const built = await ensureHigh52wCache(now, process.argv.includes('--high52w'));
    if (built > 0) console.log(`[${new Date().toISOString()}] built 52W-high cache for ${built} portfolios`);
  } catch (err) {
    console.warn('ensureHigh52wCache failed:', err);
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
