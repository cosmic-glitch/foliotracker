-- Rolling 1-minute overnight price bars sampled from Yahoo v7
-- (&overnightPrice=true) during the 23/5 overnight session (9 p.m.–4 a.m. ET,
-- Sun–Thu). Keyed on the ET trading date the overnight session belongs to
-- (e.g. Monday for Sunday 9 p.m.–Monday 4 a.m.) and pruned after a few days.

CREATE TABLE IF NOT EXISTS overnight_bars (
  trading_date TEXT NOT NULL,
  ticker VARCHAR(20) NOT NULL,
  ts TIMESTAMPTZ NOT NULL,
  price DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (trading_date, ticker, ts)
);

ALTER TABLE overnight_bars ENABLE ROW LEVEL SECURITY;
-- Service role only; no anon policy (accessed via service key in api/_lib/db.ts)
