// The market + group-membership gate runs before EVERY market API request
// (exchange-state polling, orders, history, predictions), so it must be a
// single round trip, not market-then-membership sequentially.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { uid, makeQuerySpy } from './helpers.js';
const { query, pool } = require('../server/db');
const { loadMarketWithMembership } = require('../server/queries/marketAccess');

const MEMBER = uid('ma-member');
const OUTSIDER = uid('ma-outsider');
let GROUP, marketId;

beforeAll(async () => {
  await query(
    `INSERT INTO users (id, email, starting_points) VALUES ($1,$2,1000),($3,$4,1000) ON CONFLICT (id) DO NOTHING`,
    [MEMBER, `${MEMBER}@t.internal`, OUTSIDER, `${OUTSIDER}@t.internal`]
  );
  const g = await query(`INSERT INTO groups (name, owner_id) VALUES ('g',$1) RETURNING id`, [MEMBER]);
  GROUP = g.rows[0].id;
  await query(`INSERT INTO group_members (group_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [GROUP, MEMBER]);
  const m = await query(
    `INSERT INTO markets (group_id, creator_id, title, type, state) VALUES ($1,$2,'access test','binary','open') RETURNING id`,
    [GROUP, MEMBER]
  );
  marketId = m.rows[0].id;
});
afterAll(async () => {
  await pool.end();
});

describe('loadMarketWithMembership', () => {
  it('returns the market for a member in exactly one query', async () => {
    const spy = makeQuerySpy(query);
    const res = await loadMarketWithMembership(marketId, MEMBER, spy);
    expect(res.market).toBeDefined();
    expect(res.market.id).toBe(marketId);
    expect(res.market.group_id).toBe(GROUP);
    expect(res.market.state).toBe('open');
    expect(spy.calls.length).toBe(1);
  });

  it('reports forbidden for a non-member', async () => {
    const res = await loadMarketWithMembership(marketId, OUTSIDER, query);
    expect(res.forbidden).toBe(true);
    expect(res.market).toBeUndefined();
  });

  it('reports notFound for a missing market', async () => {
    const res = await loadMarketWithMembership('00000000-0000-0000-0000-000000000000', MEMBER, query);
    expect(res.notFound).toBe(true);
  });
});
