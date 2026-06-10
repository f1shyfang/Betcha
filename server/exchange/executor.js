// Transactional trade executor (margin/equity model, Plan 4). One txn under a
// per-market advisory lock. Supports leverage + human shorting: positions lock
// margin = positionMargin(); fills realize P&L on reductions to
// ledger_entries('realized_pnl'); no premium booked. availableCash nets margin
// + open-order escrow. The bot (allowShort) skips margin/short/leverage checks.
//
// All fill side effects are written in a constant number of batched queries
// (unnest arrays), independent of how many makers an order sweeps. The matching
// core (executeOnBook) runs against a caller-supplied in-memory book inside an
// already-open transaction, so the bot driver can place its whole ladder in one
// txn with one book load (see botDriver.js).
const { loadBook } = require('./book');
const { matchOrder } = require('./matching');
const { applyFill } = require('./positions');
const { positionMargin } = require('./positionMargin');
const { liquidationPrice } = require('./liquidation');

// Effective leverage of the RESULTING position: opening, adding to, or flipping
// into a position takes the new order's leverage; a pure same-side reduction
// keeps the position's prior leverage; flat is irrelevant.
function effectiveLeverage(beforeShares, beforeLev, afterShares, orderLev) {
  if (afterShares === 0) return 1;
  const flipped = beforeShares !== 0 && Math.sign(afterShares) !== Math.sign(beforeShares);
  const increased = Math.abs(afterShares) > Math.abs(beforeShares);
  return (flipped || increased) ? orderLev : beforeLev;
}
// True when the order opens, increases, or flips the position (a NEW exposure
// that must be margin-checked and liquidation-validated). False for pure reduces.
function isOpeningOrIncreasing(beforeShares, afterShares) {
  if (afterShares === 0) return false;
  const flipped = beforeShares !== 0 && Math.sign(afterShares) !== Math.sign(beforeShares);
  return flipped || Math.abs(afterShares) > Math.abs(beforeShares);
}

async function loadPosition(q, marketId, userId) {
  const { rows } = await q(
    `SELECT shares, avg_entry, realized_pnl, leverage FROM positions WHERE market_id=$1 AND user_id=$2`,
    [marketId, userId]);
  if (rows.length === 0) return { shares: 0, avgEntry: 0, realizedPnl: 0, leverage: 1 };
  return { shares: Number(rows[0].shares), avgEntry: Number(rows[0].avg_entry), realizedPnl: Number(rows[0].realized_pnl), leverage: Number(rows[0].leverage) };
}

// One round trip for any number of users; absent rows come back as the same
// flat default loadPosition uses.
async function loadPositionsBatch(q, marketId, userIds) {
  const { rows } = await q(
    `SELECT user_id, shares, avg_entry, realized_pnl, leverage
     FROM positions WHERE market_id=$1 AND user_id = ANY($2)`,
    [marketId, userIds]);
  const byUser = new Map();
  for (const r of rows) {
    byUser.set(r.user_id, { shares: Number(r.shares), avgEntry: Number(r.avg_entry), realizedPnl: Number(r.realized_pnl), leverage: Number(r.leverage) });
  }
  for (const u of userIds) {
    if (!byUser.has(u)) byUser.set(u, { shares: 0, avgEntry: 0, realizedPnl: 0, leverage: 1 });
  }
  return byUser;
}

// Batched upsert of every touched position. entries: [{ userId, pos, leverage }].
async function savePositionsBatch(q, marketId, entries) {
  if (entries.length === 0) return;
  const users = [], shares = [], avgEntries = [], realized = [], margins = [], leverages = [];
  for (const { userId, pos, leverage } of entries) {
    const lev = pos.shares === 0 ? 1 : (leverage || 1);
    users.push(userId);
    shares.push(pos.shares);
    avgEntries.push(pos.avgEntry);
    realized.push(Math.round(pos.realizedPnl));
    margins.push(positionMargin({ shares: pos.shares, avgEntry: pos.avgEntry, leverage: lev }));
    leverages.push(lev);
  }
  await q(
    `INSERT INTO positions (market_id, user_id, shares, avg_entry, realized_pnl, margin_posted, leverage, updated_at)
     SELECT $1, u.user_id, u.shares, u.avg_entry, u.realized_pnl, u.margin_posted, u.leverage, now()
     FROM unnest($2::text[], $3::int[], $4::numeric[], $5::int[], $6::int[], $7::int[])
       AS u(user_id, shares, avg_entry, realized_pnl, margin_posted, leverage)
     ON CONFLICT (market_id, user_id) DO UPDATE SET
       shares=EXCLUDED.shares, avg_entry=EXCLUDED.avg_entry, realized_pnl=EXCLUDED.realized_pnl,
       margin_posted=EXCLUDED.margin_posted, leverage=EXCLUDED.leverage, updated_at=now()`,
    [marketId, users, shares, avgEntries, realized, margins, leverages]);
}

async function availableCashTx(q, userId) {
  const { rows } = await q(
    `SELECT (
       COALESCE((SELECT starting_points FROM users WHERE id=$1),2000)
       + COALESCE((SELECT SUM(delta) FROM ledger_entries WHERE user_id=$1),0)
       - COALESCE((SELECT SUM(margin_posted) FROM positions WHERE user_id=$1),0)
       - COALESCE((SELECT SUM(CASE WHEN side='buy'
                                   THEN CEIL((price*(quantity-filled_quantity))::numeric/leverage)
                                   ELSE CEIL(((100-price)*(quantity-filled_quantity))::numeric/leverage) END)
                   FROM orders WHERE user_id=$1 AND status IN ('open','partial')),0)
     )::int AS cash`, [userId]);
  return rows[0].cash;
}

function addToBook(book, order) {
  // Arrays stay sequence-ascending: a freshly inserted order always has the
  // largest sequence, so push preserves loadBook's ORDER BY sequence ASC.
  book.byId.set(order.id, order);
  (order.side === 'buy' ? book.bids : book.asks).push(order);
}

// Executes one validated order against an open transaction `q` that already
// holds the per-market advisory lock. `book` is mutated in place (maker
// quantities reduced, filled makers pruned, residual appended) so a caller
// placing several orders in one txn keeps a consistent view. The caller is
// responsible for the market-open check and any margin checks.
async function executeOnBook(q, book, { marketId, userId, side, price, qty, leverage }) {
  const { rows: orows } = await q(
    `INSERT INTO orders (market_id, user_id, side, price, quantity, filled_quantity, leverage, status)
     VALUES ($1,$2,$3,$4,$5,0,$6,'open') RETURNING id, sequence`,
    [marketId, userId, side, price, qty, leverage]);
  const incomingId = orows[0].id;
  const sequence = Number(orows[0].sequence);

  const { fills, filledQty, residualQty } = matchOrder({ side, price, qty }, book);

  if (fills.length === 0) {
    // Pure resting order: the INSERT above already wrote its final state.
    addToBook(book, { id: incomingId, userId, side, price, qty: residualQty, sequence, leverage });
    return { orderId: incomingId, fills, filledQty, residualQty };
  }

  const makerUsers = [...new Set(fills.map((f) => f.makerUserId).filter((u) => u !== userId))];
  const posByUser = await loadPositionsBatch(q, marketId, [userId, ...makerUsers]);

  let takerPos = posByUser.get(userId);
  const takerSharesBefore = takerPos.shares;
  const takerLevBefore = takerPos.leverage;
  const takerRealizedBefore = takerPos.realizedPnl;
  const makerPos = new Map();
  const makerOrderLev = new Map();
  const makerSharesBefore = new Map();
  const makerLevBefore = new Map();
  const makerRealizedBefore = new Map();

  for (const fill of fills) {
    const maker = book.byId.get(fill.makerId);
    takerPos = applyFill(takerPos, side, fill.price, fill.qty);
    if (maker.userId === userId) {
      takerPos = applyFill(takerPos, maker.side, fill.price, fill.qty);
    } else {
      if (!makerPos.has(maker.userId)) {
        const mp = posByUser.get(maker.userId);
        makerPos.set(maker.userId, mp);
        makerOrderLev.set(maker.userId, maker.leverage || mp.leverage || 1);
        makerSharesBefore.set(maker.userId, mp.shares);
        makerLevBefore.set(maker.userId, mp.leverage);
        makerRealizedBefore.set(maker.userId, mp.realizedPnl);
      }
      makerPos.set(maker.userId, applyFill(makerPos.get(maker.userId), maker.side, fill.price, fill.qty));
    }
  }

  // Batched writes — one query each regardless of fill count.
  await q(
    `UPDATE orders o
     SET filled_quantity = o.filled_quantity + v.qty,
         status = CASE WHEN o.filled_quantity + v.qty >= o.quantity THEN 'filled' ELSE 'partial' END
     FROM (SELECT unnest($1::uuid[]) AS id, unnest($2::int[]) AS qty) v
     WHERE o.id = v.id`,
    [fills.map((f) => f.makerId), fills.map((f) => f.qty)]);

  await q(
    `INSERT INTO trades (market_id, price, quantity, taker_order_id, maker_order_id, taker_user, maker_user)
     SELECT $1, t.price, t.qty, $2, t.maker_order_id, $3, t.maker_user
     FROM unnest($4::int[], $5::int[], $6::uuid[], $7::text[]) AS t(price, qty, maker_order_id, maker_user)`,
    [marketId, incomingId, userId,
     fills.map((f) => f.price), fills.map((f) => f.qty), fills.map((f) => f.makerId), fills.map((f) => f.makerUserId)]);

  const ledgerUsers = [];
  const ledgerDeltas = [];
  const takerRealizedDelta = Math.round(takerPos.realizedPnl - takerRealizedBefore);
  if (takerRealizedDelta !== 0) { ledgerUsers.push(userId); ledgerDeltas.push(takerRealizedDelta); }
  for (const [mUser, mPos] of makerPos) {
    const d = Math.round(mPos.realizedPnl - makerRealizedBefore.get(mUser));
    if (d !== 0) { ledgerUsers.push(mUser); ledgerDeltas.push(d); }
  }
  if (ledgerUsers.length > 0) {
    // ux_ledger_market_user_reason is UNIQUE on (market_id, user_id, reason):
    // realized P&L accumulates into the one row per user per market.
    await q(
      `INSERT INTO ledger_entries (user_id, market_id, delta, reason)
       SELECT l.user_id, $1, l.delta, 'realized_pnl'
       FROM unnest($2::text[], $3::int[]) AS l(user_id, delta)
       ON CONFLICT (market_id, user_id, reason)
       DO UPDATE SET delta = ledger_entries.delta + EXCLUDED.delta`,
      [marketId, ledgerUsers, ledgerDeltas]);
  }

  const positionEntries = [
    { userId, pos: takerPos, leverage: effectiveLeverage(takerSharesBefore, takerLevBefore, takerPos.shares, leverage) },
  ];
  for (const [mUser, mPos] of makerPos) {
    positionEntries.push({
      userId: mUser,
      pos: mPos,
      leverage: effectiveLeverage(makerSharesBefore.get(mUser), makerLevBefore.get(mUser), mPos.shares, makerOrderLev.get(mUser)),
    });
  }
  await savePositionsBatch(q, marketId, positionEntries);

  const incomingStatus = filledQty >= qty ? 'filled' : (filledQty > 0 ? 'partial' : 'open');
  await q(`UPDATE orders SET filled_quantity=$2, status=$3 WHERE id=$1`, [incomingId, filledQty, incomingStatus]);

  // Reflect the fills in the in-memory book.
  for (const fill of fills) {
    const maker = book.byId.get(fill.makerId);
    maker.qty -= fill.qty;
    if (maker.qty <= 0) book.byId.delete(maker.id);
  }
  book.bids = book.bids.filter((o) => o.qty > 0);
  book.asks = book.asks.filter((o) => o.qty > 0);
  if (residualQty > 0) {
    addToBook(book, { id: incomingId, userId, side, price, qty: residualQty, sequence, leverage });
  }

  return { orderId: incomingId, fills, filledQty, residualQty };
}

async function placeOrder(input, deps) {
  const { marketId, userId, side, price, qty, type, allowShort = false, leverage = 1 } = input;
  if (type === 'market') return { status: 'error', error: 'market_orders_plan3' };

  const client = await deps.getClient();
  const q = (text, params) => client.query(text, params);
  try {
    await q('BEGIN');
    await q('SELECT pg_advisory_xact_lock(hashtext($1))', [marketId]);

    const { rows: mrows } = await q(
      `SELECT m.mechanism, m.state, c.max_leverage, c.maintenance_margin
       FROM markets m LEFT JOIN market_exchange_config c ON c.market_id = m.id
       WHERE m.id=$1`, [marketId]);
    if (mrows.length === 0 || mrows[0].mechanism !== 'exchange' || mrows[0].state !== 'open') {
      await q('ROLLBACK'); return { status: 'error', error: 'market_not_open' };
    }
    const maxLev = mrows[0].max_leverage || 1;
    const maint = mrows[0].maintenance_margin || 3;

    if (!allowShort) {
      if (!Number.isInteger(leverage) || leverage < 1 || leverage > maxLev) {
        await q('ROLLBACK'); return { status: 'error', error: 'invalid_leverage' };
      }
      const before = await loadPosition(q, marketId, userId);
      const after = applyFill({ shares: before.shares, avgEntry: before.avgEntry, realizedPnl: 0 }, side, price, qty);
      const effLevCheck = effectiveLeverage(before.shares, before.leverage, after.shares, leverage);
      const marginBefore = positionMargin({ shares: before.shares, avgEntry: before.avgEntry, leverage: before.leverage });
      const marginAfter = positionMargin({ shares: after.shares, avgEntry: after.avgEntry, leverage: effLevCheck });
      const deltaMargin = marginAfter - marginBefore;
      if (deltaMargin > 0) {
        const cash = await availableCashTx(q, userId);
        if (deltaMargin > cash) { await q('ROLLBACK'); return { status: 'error', error: 'insufficient_margin' }; }
      }
      if (isOpeningOrIncreasing(before.shares, after.shares)) {
        const posSide = after.shares > 0 ? 'buy' : 'sell';
        const liq = liquidationPrice({ side: posSide, entry: after.avgEntry, leverage: effLevCheck, maintenanceMargin: maint });
        const bad = posSide === 'buy' ? (liq >= after.avgEntry) : (liq <= after.avgEntry);
        if (bad) { await q('ROLLBACK'); return { status: 'error', error: 'leverage_too_high' }; }
      }
    }

    const lev = allowShort ? Math.min(leverage || 1, 10) : leverage;
    const book = await loadBook(marketId, q);
    const result = await executeOnBook(q, book, { marketId, userId, side, price, qty, leverage: lev });

    await q('COMMIT');
    return { status: 'ok', orderId: result.orderId, fills: result.fills, filledQty: result.filledQty, residualQty: result.residualQty };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { placeOrder, executeOnBook, effectiveLeverage, isOpeningOrIncreasing };
