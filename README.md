# Dobby

## What's new for Long Tail

Dobby already existed: statement imports, email auto-fetch, connected wallets,
categories, budgets, insights and tax readiness are the existing product. The
Long Tail work adds exactly two things:

- **Solana wallet import** (`web/features/solana-import` and
  `api/src/features/solana-import`) — paste a read-only Solana address, read the
  last 12 months of on-chain movements, and get totals, yield and an advisory
  Nigeria tax estimate.
- **CoinGecko pricing** — every movement is priced at the time it happened,
  including long-tail tokens that are not on a centralised price list.

Nothing existing was refactored to make this work. The feature plugs into
Clerk auth, the user's Dobby categories, and the existing Nigeria tax module.

## How Coingecko API is used

All calls are server-side against `https://pro-api.coingecko.com/api/v3` with
the `x-cg-pro-api-key` header:

| Endpoint | Why |
|---|---|
| `GET /onchain/networks/solana/tokens/{mint}` | Resolve a mint to its CoinGecko id and metadata. A missing id is how we detect a long-tail token. |
| `GET /coins/{id}/market_chart/range` | Historical prices for a listed coin over the whole import window, in `ngn` first (CoinGecko supports it) with a `usd` fallback. |
| `GET /onchain/networks/solana/tokens/{mint}/ohlcv/day` | Daily OHLCV candle for a token with no listed history. The candle's close is the price for that day. |
| `GET /simple/price?ids=tether&vs_currencies=usd,ngn` | The USD→NGN rate used when a quote comes back in USD. |

Prices are cached by token + UTC day in process, so the same price is never
fetched twice. Calls are serialised with a 250 ms gap and retried on 429/5xx.
If neither source has a price, the row says **Price unavailable** and accepts a
price typed by the user — the importer never guesses.

## How Solana is used

History is read from a public address only; there is no wallet connection and no
signing. The API prefers:

1. **Helius Enhanced Transactions** — `GET /v0/addresses/{address}/transactions`
   with `token-accounts=balanceChanged`, `gte-time` (12 months), 100 per page and
   `before-signature` paging. Native SOL and SPL transfers, swaps and reward
   sources arrive parsed. `getAssetBatch` (DAS) resolves token symbols.
2. **Alchemy** (`ALCHEMY_SOLANA_API_URL`) — the existing wallet provider's
   `getAssetTransfers`, for deployments that already have a Solana Alchemy key.
3. **Solana public RPC** — `getSignaturesForAddress` plus parsed
   `getTransaction`, capped to a recent window, so the feature works without a
   provider key.

Each transaction becomes one record per token movement: date, type (received,
sent, swap, yield), token address, symbol and amount. Swaps produce an outgoing
and incoming leg so both sides can be priced. Conversions map to Dobby's
stablecoin transfer categories and count toward the 1.5% stamp-duty note; yield
maps to **Yield / investment income** and is the only receipt the estimate
treats as taxable income. Every figure is advisory, with the same wording the
Tax tab uses.

## Setup

```bash
cd api
npm install
cp .env.example .env    # fill CLERK_SECRET_KEY, DATABASE_URL, COINGECKO_API_KEY
npm run prisma:generate
npm run dev             # http://localhost:4000

cd ../web
npm install
cp .env.example .env    # fill NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
npm run dev             # http://localhost:3000
```

Then open `/solana-import` (or **Solana import** in the sidebar), paste an
address and press Import. `SOLANA_RPC_KEY` (Helius) is recommended; without it
the importer falls back to Alchemy or the capped public RPC. Both keys are
documented in `api/.env.example`; never commit a real key.

Dobby is a personal finance and bookkeeping workspace — income, expenses,
budgets, transactions, insights, and tax readiness in one calm interface.

Built with Next.js (App Router), React, TypeScript, Tailwind CSS v4,
shadcn/ui primitives on Base UI, Recharts, Phosphor icons, and Motion.

## App (`web/`)

| Route | Page |
|---|---|
| `/` | Landing — hero, features and footer, free with no pricing or trial (public; signed-in users redirect to `/app`) |
| `/app` | Dashboard — income vs expenses, budget snapshot, recent transactions, tax insights, needs-attention queue |
| `/transactions` | Searchable, sortable, filterable transaction table with bulk export/delete, detail drawer, and edit/import flows |
| `/budget` | Per-category budgets (fixed or % of income) with progress tracking, donut summary, and a detail drawer (monthly bars, tracked-source split, transactions) |
| `/insights` | Overview (net income, expenses, cash balance, AI summaries, cash-flow chart) and Tax (deductions, position, checklist, Q&A) tabs with a custom date-range picker |
| `/solana-import` | Long Tail: paste a Solana address, price the last 12 months with CoinGecko, and see totals, yield and an advisory Nigeria tax estimate |

Design system: Rift Labs tokens (Allo typeface with tabular numerals,
hairline borders, single indigo accent) applied over real shadcn
components, with full light/dark (system) theming.

```bash
cd web
npm install
npm run dev     # http://localhost:3000
npm run build
```

## Skills (`opencode:skills/`)

- `rift-labs` — the Rift Labs product design system all UI follows.
- `analytics-bookkeeping-dashboard` — dashboard patterns and references.

## Prototype (`rift-labs-demo/`)

The original static HTML prototype that preceded the Next.js migration.
