-- Exchange hot-path indexes (see test/exchangePerf.vitest.js).
--
-- Read paths these serve, all polled per exchange page view or run per order:
--   orders(market_id, created_at)      recent-orders feed + bot-band history
--   orders(market_id, user_id, ...)    viewer's open orders, bot order history
--   orders(user_id) partial            open-order escrow term of availableCash
--   positions(user_id)                 locked-margin term of availableCash
--   trades(market_id) INCLUDE qty      cumulative-volume sum (index-only scan)
--
-- Same caveat as 009: IF NOT EXISTS keeps re-runs cheap; if these tables ever
-- get large, rebuild with CREATE INDEX CONCURRENTLY outside a transaction.
BEGIN;

CREATE INDEX IF NOT EXISTS ix_orders_market_created
  ON orders (market_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ix_orders_market_user
  ON orders (market_id, user_id, created_at);

CREATE INDEX IF NOT EXISTS ix_orders_user_open
  ON orders (user_id) WHERE status IN ('open','partial');

CREATE INDEX IF NOT EXISTS ix_positions_user
  ON positions (user_id);

CREATE INDEX IF NOT EXISTS ix_trades_market_quantity
  ON trades (market_id) INCLUDE (quantity);

COMMIT;
