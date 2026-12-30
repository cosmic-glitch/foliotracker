-- Lock down every table in the public schema to the service role.
-- The app never uses the anon key (all server code and scripts use
-- SUPABASE_SERVICE_KEY, which bypasses RLS), so: RLS on everywhere, no policies.
-- scripts/migrate-lockdown-rls.ts applies this generically (every public table,
-- every policy) and reports views/functions; this file records the known set.

BEGIN;

ALTER TABLE analytics_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE fundamentals_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE portfolio_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE portfolio_viewers ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE share_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticker_news_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE upcoming_events ENABLE ROW LEVEL SECURITY;

-- Legacy public-read policies from 001/002 (exposed portfolios.password_hash
-- and private holdings to the anon key).
DROP POLICY IF EXISTS "Allow public read access on portfolios" ON portfolios;
DROP POLICY IF EXISTS "Allow public read access on holdings" ON holdings;
DROP POLICY IF EXISTS "Allow public read access on daily_prices" ON daily_prices;
DROP POLICY IF EXISTS "Allow public read access on price_cache" ON price_cache;

COMMIT;
