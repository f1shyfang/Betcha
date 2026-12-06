# Betcha

> **Settle it, don't argue about it.**
> Betcha is a social prediction market where friends spin up a market on anything, put points behind their opinions, and settle it on a leaderboard. It pairs a one-tap points flow with a real limit-order-book exchange engine — matching, margin, leverage, liquidation, and a seeded bot market maker — running as a single Next.js app on Postgres.

[![Next.js](https://img.shields.io/badge/Next.js-14.2.5-000000?style=flat-square)](https://nextjs.org)
[![React](https://img.shields.io/badge/React-18.3.1-61DAFB?style=flat-square)](https://react.dev)
[![Postgres](https://img.shields.io/badge/Postgres-Neon-336791?style=flat-square)](https://neon.tech)
[![Better Auth](https://img.shields.io/badge/Auth-Better_Auth-FF5A5F?style=flat-square)](https://better-auth.com)
[![Vitest](https://img.shields.io/badge/Tests-193_cases_in_34_suites-brightgreen?style=flat-square)](#testing)

---

## Demo & Visual Preview

<p align="center">
  <img src="docs/media/betcha-walkthrough.gif" alt="Animated walkthrough: landing page, sign up, create a group, create a market, place a prediction" width="100%">
  <br>
  <sub><b>▶ The full loop, recorded end to end:</b> landing page → sign up → create a group → open the group dashboard → create a market → place a prediction, with odds and balance updating live.</sub>
</p>

<p align="center">
  <img src="01 markets home 3.png" alt="Betcha markets home listing open markets with odds and group context" width="100%">
  <br>
  <sub>Static captures live in the repo root (<code>01 markets home 3.png</code> → <code>06-resolve-market 3.PNG</code>); the same flow is scaffolded as a Remotion composition in <code>betcha-demo/</code>.</sub>
</p>

---

## The Vision

Group-chat bets evaporate. Someone says "wanna bet?", everyone laughs, and nothing is ever settled — no odds, no record, no accountability, and no one remembers who called it. Meanwhile, the tools that *do* track predictions feel like Bloomberg terminals: dense, cold, and built for traders rather than friends.

**Betcha** restructures the friendly disagreement:

1. **Instant:** Create a market, pick a group, and take a side in seconds. Odds and standings are legible at the moment of decision, never a wall of numbers.
2. **Social by construction:** Groups, shareable invite links, member-only markets, and a leaderboard that surfaces real names — the group *is* the feature, not a footnote.
3. **Serious engine, unserious vibe:** Under the playful UI sits a proper CLOB exchange — price-time-priority matching, transactional fills, mark-to-mid pricing, margin and leverage, an insurance fund, and liquidation — so a two-person bet and a many-sided market both settle fairly. Stakes are points and bragging rights, never real money.

---

## Architecture

```mermaid
flowchart TD
    subgraph Client ["Client / Next.js Pages Router"]
        UI["pages/* — markets, groups, leaderboard, join"]
        EX["components/ExchangeMarket.jsx + ProMarketView.jsx"]
        AC["lib/authClient.js (Better Auth, cookie session)"]
    end

    subgraph API ["API Routes — pages/api/*"]
        MKT["/api/markets, /api/markets/:id/*"]
        ORD["/api/markets/:id/orders (idempotent)"]
        GRP["/api/groups, /invites, /leaderboard, /join"]
        AU["/api/auth/[...all]"]
    end

    subgraph Core ["Exchange Core — server/exchange/*"]
        EXE["executor.js — one txn, per-market advisory lock"]
        MATCH["matching.js — pure CLOB price-time match"]
        POS["positions.js · margin.js · liquidation.js · insurance.js"]
        BOT["botDriver.js + botQuoter.js — seeded market maker"]
        STATE["exchangeState.js · marketHistory.js · markPrice.js"]
    end

    subgraph Data ["External"]
        PG[("Postgres / Neon — db/migrations 001–014")]
        S3["AWS S3 — resolution evidence uploads"]
    end

    UI --> EX
    EX --> AC
    EX -->|poll state| MKT
    ORD --> EXE
    MKT --> STATE
    AU --> AC
    ORD -->|txn| EXE
    EXE --> MATCH
    EXE --> POS
    ORD --> BOT
    BOT --> MATCH
    STATE --> PG
    POS --> PG
    GRP --> PG
    MKT --> S3
```

**Why a monolith:** one `npm run dev` serves both pages and API routes, so the storefront, the exchange engine, and the bot all share a single Postgres transaction boundary. Money-ish invariants (escrow, margin, P&L) never cross a network hop.

### The exchange engine

Each module in `server/exchange/` is deliberately either *pure* (testable without a DB) or a thin transactional driver:

| Concern | Module | Behavior |
|---|---|---|
| Matching | `matching.js` | Pure CLOB: maker-price fills, best-first, ties broken by sequence (time priority). No DB, no mutation. |
| Execution | `executor.js` | One transaction under a per-market advisory lock. Batched `unnest` writes make fill cost constant regardless of how many makers an order sweeps. |
| Risk | `margin.js` | Max loss per share bounded by the 0–100 binary payout; margin rounds **up** so the system is never under-collateralized. |
| Pricing | `markPrice.js` | Mid of best bid/ask — never the last trade — so unrealized P&L and liquidation resist single-print manipulation. |
| Liquidity | `botQuoter.js` | Bot posts a ladder around fair value, spreading fixed and skewing by inventory. Seed weight `1/(1+volume/scale)` decays, so price converges from the creator seed to discovered mark. |
| Solvency | `liquidation.js`, `insurance.js` | Liquidation price from effective leverage; insurance fund absorbs shortfalls. |

### The Pro view

`components/ProMarketView.jsx` (toggled in `ExchangeMarket.jsx`, persisted in `localStorage`) renders a `lightweight-charts` price series with the bot's bid/ask band, bot-vs-human book split, and an event feed. All of its derivation lives in the pure `lib/proView.js` helpers, which is what makes the view cheap to test.

---

## Getting started

```bash
npm install
# create .env.local with DATABASE_URL and the S3 keys (see Environment below)
npm run migrate              # applies db/migrations/*.sql in order
npm run dev
```

Open http://localhost:3000.

### Environment

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection (SSL auto-detected for `neon.tech`) |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | Server-side Supabase access (legacy) |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Browser auth (legacy) |
| `S3_BUCKET_NAME`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Resolution evidence uploads |
| `S3_PUBLIC_BASE_URL` | Optional custom CDN domain for uploaded files |
| `NEXT_PUBLIC_API_URL` | Optional; blank means same-origin `/api/*` |

Auth is Better Auth with email/password and cookie sessions (`lib/auth.js`), backed by the same Postgres pool. New auth users are mirrored into the domain `users` table inside a `databaseHooks.user.create.after` hook, so `id` stays identical across every FK in groups, markets, predictions, and the ledger.

### Scripts

- `npm run dev` — full-stack app locally
- `npm run build` / `npm run start` — production build and server
- `npm run migrate` — apply every SQL migration in `db/migrations/` in numeric order
- `npm test` — resolve-flow integration test
- `npm run test:dburl` — connection-string resolution test
- `npm run test:perf` — Vitest suites (see below)

---

## Testing

34 Vitest suites / 193 test cases cover the engine and the pure view helpers: matching, execution, settlement, margin and effective leverage, liquidation, insurance, bot quoting and driving, mark price, book depth, history, the Pro view series/depth/event-feed helpers, plus schema and index assertions.

Integration suites run **serially** against an ephemeral Neon branch, not a mock:

```bash
# .env.test.local
DATABASE_URL=postgres://...@ep-....neon.tech/betcha_test
```

```bash
npm run test:perf
```

`vitest.config.js` uses a single fork with `fileParallelism: false` because suites share one database; isolation comes from unique per-suite IDs plus teardown. `test/setup.js` fails fast if `DATABASE_URL` is missing and warns if it does not look like the `ci-perf-tests` branch, as a guardrail against pointing tests at production.

> The suite was not executed while writing this README — no `.env.test.local` credentials were available in this environment. Pure modules (`markPrice`, `requiredMargin`, `matching.matchOrder`) were smoke-checked directly and behave as documented above.

---

## API endpoints

- `GET /api/health`
- `POST /api/waitlist`
- `GET|POST /api/markets` · `GET /api/markets/:id` · `GET /api/markets/:id/exchange-state` · `GET /api/markets/:id/history`
- `POST /api/markets/:id/orders` · `DELETE /api/markets/:id/orders/:orderId` — idempotent placement
- `POST /api/markets/:id/bot-requote` · `POST /api/markets/:id/liquidate`
- `POST /api/markets/:id/resolve` · `GET|POST /api/markets/:id/predictions`
- `GET|POST /api/groups` · `GET /api/groups/:id/leaderboard` · `GET|POST /api/groups/:id/invites` · `POST /api/groups/join`
- `POST /api/support/upload-url` · `POST /api/support/chatbot` — resolution evidence and note drafting
- `POST /api/users/profile`
- `/api/auth/[...all]` — Better Auth handler

---

## Project docs

| File | Contents |
|---|---|
| `PRODUCT.md` | Users, purpose, brand personality, anti-references, design principles, WCAG 2.2 AA targets |
| `DESIGN.md` | Typography, `#FF5A5F`-led palette, 8px spacing scale, motion, decisions log |
| `TODOS.md` | Prioritized backlog (P0 pilot blockers first) |
| `docs/superpowers/plans/` | Exchange bot/settlement implementation plan |
| `db/migrations/` | 14 migrations: base tables → points → better-auth → exchange → settlement → leverage → perf indexes |
