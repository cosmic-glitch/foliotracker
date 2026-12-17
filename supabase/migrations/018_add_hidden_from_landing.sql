-- Hide an inactive portfolio from the landing page (list, movers, totals)
-- without deleting it: direct URLs and share links keep working. Set by hand
-- in the DB (no UI), then delete the Redis key `portfolios_list`.
ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS hidden_from_landing BOOLEAN NOT NULL DEFAULT FALSE;
