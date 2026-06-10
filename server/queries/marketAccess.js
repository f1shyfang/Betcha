const { query } = require('../db');

// The access gate for every per-market API route: fetch the market and check
// the viewer's group membership in ONE query (a LEFT JOIN on group_members),
// since this runs before any handler work — including the exchange-state poll.
// Returns { market } on success, { notFound: true } or { forbidden: true } otherwise.
async function loadMarketWithMembership(marketId, userId, q = query) {
  const { rows } = await q(
    `SELECT m.id, m.group_id, m.state, (gm.user_id IS NOT NULL) AS is_member
     FROM markets m
     LEFT JOIN group_members gm ON gm.group_id = m.group_id AND gm.user_id = $2
     WHERE m.id = $1
     LIMIT 1`,
    [marketId, userId]
  );
  const row = rows[0];
  if (!row) return { notFound: true };
  if (!row.is_member) return { forbidden: true };
  return { market: { id: row.id, group_id: row.group_id, state: row.state } };
}

module.exports = { loadMarketWithMembership };
