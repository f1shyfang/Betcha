// Performance invariants for the exchange hot paths, encoded as query-count /
// transaction-shape assertions against the real Neon test branch (the same
// philosophy as balance.vitest.js: SQL shape, not wall-clock).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { uid, makeQuerySpy, makeInflightSpy, makeGetClientSpy } from './helpers.js';
const { query, pool, getClient } = require('../server/db');
const { createExchangeMarket } = require('../server/exchange/createMarket');
const { ensureBot } = require('../server/exchange/botAccount');
const { requoteBot } = require('../server/exchange/botDriver');
const { placeOrder } = require('../server/exchange/executor');
const { getExchangeState } = require('../server/exchange/exchangeState');

const OWNER = uid('perf-owner');
let GROUP;

async function newUser(prefix) {
  const id = uid(prefix);
  await query(
    `INSERT INTO users (id, email, starting_points) VALUES ($1,$2,100000) ON CONFLICT (id) DO NOTHING`,
    [id, `${id}@t.internal`]
  );
  return id;
}

beforeAll(async () => {
  await query(
    `INSERT INTO users (id, email, starting_points) VALUES ($1,$2,100000) ON CONFLICT (id) DO NOTHING`,
    [OWNER, `${OWNER}@t.internal`]
  );
  const g = await query(`INSERT INTO groups (name, owner_id) VALUES ('g',$1) RETURNING id`, [OWNER]);
  GROUP = g.rows[0].id;
});
afterAll(async () => {
  await pool.end();
});

describe('requoteBot round trips', () => {
  it('re-quotes the full ladder in a single transaction with bounded queries', async () => {
    const { marketId } = await createExchangeMarket(
      { groupId: GROUP, creatorId: OWNER, title: 'requote perf', seedPrice: 50 },
      query
    );
    await ensureBot(marketId, query);

    const getClientSpy = makeGetClientSpy(getClient);
    const querySpy = makeQuerySpy(query);
    await requoteBot(marketId, { getClient: getClientSpy, query: querySpy });

    // The ladder actually got posted (two-sided, default config = 10 quotes).
    const { rows } = await query(
      `SELECT COUNT(*)::int AS n FROM orders WHERE market_id=$1 AND status IN ('open','partial')`,
      [marketId]
    );
    expect(rows[0].n).toBeGreaterThan(0);

    const all = [...getClientSpy.calls, ...querySpy.calls];
    const begins = all.filter((c) => /^\s*BEGIN/i.test(c.text));
    // One transaction for the whole re-quote, not one per quote.
    expect(begins.length).toBe(1);
    // Whole re-quote (reads + cancel + 10 quote placements) in a bounded
    // number of round trips. The sequential-placeOrder implementation needs ~95.
    expect(all.length).toBeLessThanOrEqual(25);
  });
});

describe('placeOrder fill-loop batching', () => {
  // Seeds nMakers resting asks from distinct users, then sweeps them all with
  // one crossing buy and returns how many queries that buy issued.
  async function queriesToSweep(nMakers) {
    const { marketId } = await createExchangeMarket(
      { groupId: GROUP, creatorId: OWNER, title: `sweep ${nMakers}`, seedPrice: 50 },
      query
    );
    for (let i = 0; i < nMakers; i++) {
      const maker = await newUser(`perf-mk${i}`);
      const r = await placeOrder(
        { marketId, userId: maker, side: 'sell', price: 60 + i, qty: 5, type: 'limit' },
        { getClient }
      );
      expect(r.status).toBe('ok');
    }
    const buyer = await newUser('perf-buyer');
    const spy = makeGetClientSpy(getClient);
    const res = await placeOrder(
      { marketId, userId: buyer, side: 'buy', price: 99, qty: 5 * nMakers, type: 'limit' },
      { getClient: spy }
    );
    expect(res.status).toBe('ok');
    expect(res.filledQty).toBe(5 * nMakers);
    return spy.calls.length;
  }

  it('issues the same number of queries no matter how many fills/makers', async () => {
    const withTwo = await queriesToSweep(2);
    const withFive = await queriesToSweep(5);
    expect(withFive).toBe(withTwo);
    expect(withTwo).toBeLessThanOrEqual(15);
  });
});

describe('getExchangeState parallelism', () => {
  it('issues every read concurrently in a single batch', async () => {
    const { marketId } = await createExchangeMarket(
      { groupId: GROUP, creatorId: OWNER, title: 'state perf', seedPrice: 50 },
      query
    );
    await ensureBot(marketId, query);
    await requoteBot(marketId, { getClient, query });

    const spy = makeInflightSpy(query);
    const state = await getExchangeState(marketId, OWNER, spy);
    expect(state.book).toBeDefined();
    // All reads fire together: max in-flight equals total queries issued.
    expect(spy.calls.length).toBeGreaterThan(0);
    expect(spy.maxInFlight()).toBe(spy.calls.length);
  });
});

describe('performance indexes (migration 014)', () => {
  // All indexes on `table` as { cols (key + included, in order), isPartial }.
  async function indexesOf(table) {
    const { rows } = await query(
      `SELECT ix.indexrelid::regclass::text AS name,
              ix.indpred IS NOT NULL AS is_partial,
              array_agg(a.attname::text ORDER BY k.ord) AS cols
       FROM pg_index ix
       JOIN pg_class t ON t.oid = ix.indrelid
       JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
       WHERE t.relname = $1
       GROUP BY 1, 2`,
      [table]
    );
    return rows;
  }
  function hasPrefix(indexes, cols, { allowPartial = true } = {}) {
    return indexes.some(
      (ix) =>
        (allowPartial || !ix.is_partial) &&
        cols.every((c, i) => ix.cols[i] === c)
    );
  }

  it('orders has a full index on (market_id, created_at) for recent-orders scans', async () => {
    expect(hasPrefix(await indexesOf('orders'), ['market_id', 'created_at'], { allowPartial: false })).toBe(true);
  });

  it('orders has an index on (market_id, user_id) for per-user order lookups', async () => {
    expect(hasPrefix(await indexesOf('orders'), ['market_id', 'user_id'])).toBe(true);
  });

  it('orders has an index leading on user_id for the open-order escrow sum', async () => {
    expect(hasPrefix(await indexesOf('orders'), ['user_id'])).toBe(true);
  });

  it('positions has an index leading on user_id for the margin sum', async () => {
    expect(hasPrefix(await indexesOf('positions'), ['user_id'])).toBe(true);
  });

  it('trades has a covering index on (market_id) INCLUDE (quantity) for the volume sum', async () => {
    expect(hasPrefix(await indexesOf('trades'), ['market_id', 'quantity'])).toBe(true);
  });
});
