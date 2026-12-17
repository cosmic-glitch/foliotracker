#!/usr/bin/env npx tsx
/**
 * Add hidden_from_landing to portfolios — hides an inactive portfolio from
 * the landing page (set by hand, no UI). Mirrors
 * supabase/migrations/018.
 */

import pg from 'pg';

async function main() {
  const dbUrl = process.env.SUPABASE_DB_URL;

  if (!dbUrl) {
    console.error('Error: SUPABASE_DB_URL must be set');
    console.error('Run: source .env.local');
    process.exit(1);
  }

  const client = new pg.Client({ connectionString: dbUrl });

  console.log('Connecting to database...');
  await client.connect();

  console.log('Running migration...');

  try {
    await client.query(
      'ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS hidden_from_landing BOOLEAN NOT NULL DEFAULT FALSE'
    );
    console.log('  Added hidden_from_landing column');
  } finally {
    await client.end();
  }

  console.log('Migration complete');
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
