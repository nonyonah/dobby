# Dobby

## Solana wallets

Solana is now selectable from **Connect wallet** in Settings, in the same chain
dropdown as Base. Paste a Base58 Solana address and Dobby reads its balances and
transfer history through the existing Alchemy Solana provider
(`ALCHEMY_API_KEY` + `ALCHEMY_SOLANA_API_URL`) — no separate import screen or
wallet connection. **Sync** writes those movements into the ledger, where the
existing categories, budgets and tax estimates pick them up.

The wallet page also shows a **tax estimate** for Solana addresses. It prices
the last 12 months of movements at the time they happened with CoinGecko Pro:
listed tokens through `GET /coins/{id}/market_chart/range`, long-tail tokens
through `GET /onchain/networks/solana/tokens/{mint}/ohlcv/day`, and the USD→NGN
rate through `GET /simple/price?ids=tether&vs_currencies=usd,ngn`. Prices are
cached by token + UTC day. Yield maps to Dobby's **Yield / investment income**
category and is what the advisory Nigeria estimate taxes; conversions map to
the stablecoin transfer categories and show the 1.5% stamp-duty note. If a token
has no quote, the panel says so and accepts a user-entered USD price.

Setup is unchanged:

```bash
cd api
npm install
cp .env.example .env    # CLERK_SECRET_KEY, DATABASE_URL, ALCHEMY_SOLANA_API_URL, COINGECKO_API_KEY
npm run prisma:generate
npm run dev             # http://localhost:4000

cd ../web
npm install
cp .env.example .env    # NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
npm run dev             # http://localhost:3000
```

Dobby is a personal finance and bookkeeping workspace — income, expenses,
budgets, transactions, insights, and tax readiness in one calm interface.

## Deployment

Both apps deploy together on Vercel. `vercel.json` defines a Next.js `web`
service and an Express `api` service, routes `/v1/*` and `/health*` to the API,
and runs the cron scheduler as a daemon. See `api/README.md` for the API
environment variables Vercel needs.

Built with Next.js (App Router), React, TypeScript, Tailwind CSS v4,
shadcn/ui primitives on Base UI, Recharts, Phosphor icons, and Motion.

## App (`web/`)

| Route | Page |
|---|---|
| `/` | Landing — hero, features and footer (public; signed-in users redirect to `/app`) |
| `/app` | Dashboard — income vs expenses, budget snapshot, recent transactions, tax insights, needs-attention queue |
| `/transactions` | Searchable, sortable, filterable transaction table with bulk export/delete, detail drawer, and edit/import flows |
| `/budget` | Per-category budgets (fixed or % of income) with progress tracking, donut summary, and a detail drawer (monthly bars, tracked-source split, transactions) |
| `/insights` | Overview (net income, expenses, cash balance, AI summaries, cash-flow chart) and Tax (deductions, position, checklist, Q&A) tabs with a custom date-range picker |

Design system: Rift Labs tokens (Allo typeface with tabular numerals,
hairline borders, single indigo accent) applied over real shadcn
components, with full light/dark (system) theming.

## Skills (`opencode:skills/`)

- `rift-labs` — the Rift Labs product design system all UI follows.
- `analytics-bookkeeping-dashboard` — dashboard patterns and references.

## Prototype (`rift-labs-demo/`)

The original static HTML prototype that preceded the Next.js migration.
