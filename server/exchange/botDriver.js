// Bot market-maker driver. Recomputes the bot's fair value and quote ladder and
// re-posts it — all in ONE transaction under the per-market advisory lock: one
// combined read (config + last trade + inventory + volume), one book load, one
// ladder cancel, then each quote runs through the executor's matching core
// against the shared in-memory book. MUST NOT be called from inside another
// order's transaction (same advisory lock -> deadlock). Trigger after a
// placeOrder has committed, or on a cron.
const { loadBook } = require('./book');
const { markPrice } = require('./markPrice');
const { convergedFairValue, desiredQuotes } = require('./botQuoter');
const { ensureBot } = require('./botAccount');
const { executeOnBook } = require('./executor');

function dedupeQuotes(quotes) {
  const seen = new Set();
  const out = [];
  for (const qte of quotes) {
    const key = `${qte.side}:${qte.price}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(qte);
  }
  return out;
}

async function requoteBot(marketId, deps) {
  const client = await deps.getClient();
  const q = (text, params) => client.query(text, params);
  try {
    await q('BEGIN');
    await q('SELECT pg_advisory_xact_lock(hashtext($1))', [marketId]);
    const bot = await ensureBot(marketId, q);

    const { rows } = await q(
      `SELECT m.state, m.mechanism,
              c.seed_price, c.bot_spread, c.bot_levels, c.bot_size_per_level, c.bot_max_inventory,
              (SELECT price FROM trades WHERE market_id=$1 ORDER BY created_at DESC LIMIT 1) AS last_trade,
              (SELECT shares FROM positions WHERE market_id=$1 AND user_id=$2) AS bot_shares,
              (SELECT COALESCE(SUM(quantity),0)::int FROM trades WHERE market_id=$1) AS volume
       FROM markets m JOIN market_exchange_config c ON c.market_id = m.id
       WHERE m.id=$1`,
      [marketId, bot]);
    if (rows.length === 0 || rows[0].mechanism !== 'exchange' || rows[0].state !== 'open') {
      await q('ROLLBACK');
      return;
    }
    const cfg = rows[0];

    const book = await loadBook(marketId, q);

    // Mark is computed with the old ladder still in the book (it anchors the
    // mid), exactly as the sequential implementation did.
    const lastTrade = cfg.last_trade === null ? null : Number(cfg.last_trade);
    const mark = markPrice(book, lastTrade);
    const effectiveMark = mark === null ? cfg.seed_price : mark;
    const inventory = cfg.bot_shares === null ? 0 : Number(cfg.bot_shares);
    const fair = convergedFairValue({ seed: cfg.seed_price, mark: effectiveMark, volume: Number(cfg.volume), scale: 1000 });

    await q(
      `UPDATE orders SET status='cancelled' WHERE market_id=$1 AND user_id=$2 AND status IN ('open','partial')`,
      [marketId, bot]);
    book.bids = book.bids.filter((o) => o.userId !== bot);
    book.asks = book.asks.filter((o) => o.userId !== bot);
    for (const o of [...book.byId.values()]) {
      if (o.userId === bot) book.byId.delete(o.id);
    }

    const quotes = dedupeQuotes(desiredQuotes({
      fairValue: fair,
      inventory,
      spread: cfg.bot_spread,
      levels: cfg.bot_levels,
      sizePerLevel: cfg.bot_size_per_level,
      maxInventory: cfg.bot_max_inventory,
      skewPerShare: 0.02,
    }));

    for (const qte of quotes) {
      await executeOnBook(q, book, { marketId, userId: bot, side: qte.side, price: qte.price, qty: qte.qty, leverage: 1 });
    }

    await q('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { requoteBot, dedupeQuotes };
