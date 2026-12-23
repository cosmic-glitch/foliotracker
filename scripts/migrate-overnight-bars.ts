#!/usr/bin/env npx tsx
/**
 * Create overnight_bars table for 1-minute sampled overnight (23/5) prices.
 * Mirrors supabase/migrations/019_add_overnight_bars.sql.
 */

import pg from 'pg';

async function main() {
  const dbUrl = process.env.SUPABASE_DB_URL;

  if (!dbUrl) {
    console.error('Error: SUPABASE_DB_URL must be set');
    console.error('Run: set -a; source .env.local; set +a');
    process.exit(1);
  }

  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS overnight_bars (
        trading_date TEXT NOT NULL,
        ticker VARCHAR(20) NOT NULL,
        ts TIMESTAMPTZ NOT NULL,
        price DOUBLE PRECISION NOT NULL,
        PRIMARY KEY (trading_date, ticker, ts)
      )
    `);
    await client.query(`DROP INDEX IF EXISTS idx_overnight_bars_date`);
    // RLS on with no policies: the anon key can't read or write via PostgREST;
    // the server's service key bypasses RLS.
    await client.query(`ALTER TABLE overnight_bars ENABLE ROW LEVEL SECURITY`);
    console.log('  Created overnight_bars table with RLS enabled');
  } finally {
    await client.end();
  }
  console.log('Migration complete');
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
