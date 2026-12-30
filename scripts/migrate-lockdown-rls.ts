#!/usr/bin/env npx tsx
/**
 * Lock every public-schema table to the service role: enable RLS on all of
 * them and drop every policy. Generic version of
 * supabase/migrations/020_lockdown_rls.sql, so a table or policy missing from
 * the migrations still gets covered. Also reports public views and
 * SECURITY DEFINER functions, which RLS alone doesn't protect.
 *
 *   --dry-run   report only, change nothing
 */

import pg from 'pg';

const dryRun = process.argv.includes('--dry-run');

async function report(client: pg.Client, label: string) {
  const tables = await client.query(
    `SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
  );
  const policies = await client.query(
    `SELECT tablename, policyname, roles::text AS roles, cmd FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename`,
  );
  const views = await client.query(
    `SELECT table_name FROM information_schema.views WHERE table_schema = 'public' ORDER BY table_name`,
  );
  const matviews = await client.query(
    `SELECT matviewname FROM pg_matviews WHERE schemaname = 'public'`,
  );
  const definerFns = await client.query(
    `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.prosecdef ORDER BY p.proname`,
  );
  console.log(`\n== ${label} ==`);
  console.log(`Tables (${tables.rows.length}):`);
  for (const t of tables.rows) console.log(`  ${t.rowsecurity ? 'RLS on ' : 'RLS OFF'}  ${t.tablename}`);
  console.log(`Policies (${policies.rows.length}):`);
  for (const p of policies.rows) console.log(`  ${p.tablename}: "${p.policyname}" ${p.cmd} to ${p.roles}`);
  console.log(`Views: ${views.rows.map((r) => r.table_name).join(', ') || 'none'}`);
  console.log(`Materialized views: ${matviews.rows.map((r) => r.matviewname).join(', ') || 'none'}`);
  console.log(`SECURITY DEFINER functions: ${definerFns.rows.map((r) => r.proname).join(', ') || 'none'}`);
  return { tables: tables.rows, policies: policies.rows };
}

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
    const before = await report(client, 'Before');
    if (dryRun) {
      console.log('\nDry run: no changes made');
      return;
    }
    await client.query('BEGIN');
    for (const t of before.tables) {
      if (!t.rowsecurity) {
        await client.query(`ALTER TABLE public."${t.tablename}" ENABLE ROW LEVEL SECURITY`);
        console.log(`  Enabled RLS on ${t.tablename}`);
      }
    }
    for (const p of before.policies) {
      await client.query(`DROP POLICY IF EXISTS "${p.policyname}" ON public."${p.tablename}"`);
      console.log(`  Dropped policy "${p.policyname}" on ${p.tablename}`);
    }
    await client.query('COMMIT');
    const after = await report(client, 'After');
    const off = after.tables.filter((t) => !t.rowsecurity).length;
    if (off || after.policies.length) throw new Error(`still ${off} tables without RLS, ${after.policies.length} policies`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
  console.log('\nMigration complete');
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
