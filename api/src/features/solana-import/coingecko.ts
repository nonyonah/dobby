import { env } from "../../config/env.js";
import { logger } from "../../lib/logger.js";
import { SOL_MINT } from "./normalize.js";
import type { PriceQuote, WalletRecord } from "./types.js";

const BASE = "https://pro-api.coingecko.com/api/v3";
const REQUEST_GAP_MS = 250;
const MAX_RETRIES = 2;

/**
 * Serialises every CoinGecko call.
 *
 * The free and lower Pro tiers meter requests per minute, and a wallet with a
 * dozen long-tail tokens would otherwise fan out one request per token per day
 * at once and spend the whole minute's budget in a second. Serialising also
 * makes the progress counter honest, because only one price is in flight.
 */
let chain: Promise<unknown> = Promise.resolve();
function limited<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    await new Promise((resolve) => setTimeout(resolve, REQUEST_GAP_MS));
    return task();
  });
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function coingeckoJson<T>(path: string): Promise<T> {
  if (!env.COINGECKO_API_KEY) throw new Error("COINGECKO_API_KEY is not configured.");

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    const response = await limited(() =>
      fetch(`${BASE}${path}`, {
        headers: { accept: "application/json", "x-cg-pro-api-key": env.COINGECKO_API_KEY! },
        signal: AbortSignal.timeout(20_000),
      }),
    );

    if (response.ok) return (await response.json()) as T;

    if (response.status === 429 && attempt < MAX_RETRIES) {
      const retryAfter = Number(response.headers.get("retry-after") ?? 0);
      await new Promise((resolve) => setTimeout(resolve, retryAfter > 0 ? retryAfter * 1000 : 2_500));
      continue;
    }
    if (response.status >= 500 && attempt < MAX_RETRIES) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      continue;
    }
    throw new Error(`CoinGecko returned ${response.status} for ${path}`);
  }
  throw new Error(`CoinGecko failed for ${path}`);
}

function dayKey(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 10);
}

function dayBounds(day: string): { start: number; end: number } {
  const start = Math.floor(new Date(`${day}T00:00:00.000Z`).getTime() / 1000);
  return { start, end: start + 86_400 };
}

const coinIdCache = new Map<string, string | null>();
/**
 * Final quote per token per UTC day. Null means "asked and there is no price",
 * which is cached too — a token with no market must not be re-queried for every
 * row that references it.
 */
const priceCache = new Map<string, PriceQuote | null>();

let nairaRate: { value: number; expires: number } | null = null;

/** Naira per US dollar, from CoinGecko's own tether quote. Cached for six hours. */
export async function getNairaPerUsd(): Promise<number | null> {
  if (nairaRate && nairaRate.expires > Date.now()) return nairaRate.value;
  try {
    const body = await coingeckoJson<{ tether?: { usd?: number; ngn?: number } }>(
      "/simple/price?ids=tether&vs_currencies=usd,ngn",
    );
    const usd = Number(body.tether?.usd ?? 0);
    const ngn = Number(body.tether?.ngn ?? 0);
    if (!(usd > 0) || !(ngn > 0)) return null;
    const value = ngn / usd;
    nairaRate = { value, expires: Date.now() + 6 * 60 * 60 * 1000 };
    return value;
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      "solana import: naira rate lookup failed",
    );
    return null;
  }
}

async function resolveCoinId(mint: string): Promise<string | null> {
  if (coinIdCache.has(mint)) return coinIdCache.get(mint) ?? null;
  try {
    const body = await coingeckoJson<{ data?: { attributes?: { coingecko_coin_id?: string | null } } }>(
      `/onchain/networks/solana/tokens/${mint}`,
    );
    const id = body.data?.attributes?.coingecko_coin_id ?? null;
    coinIdCache.set(mint, id);
    return id;
  } catch {
    // A 404 here is ordinary: the token simply has no CoinGecko id yet.
    coinIdCache.set(mint, null);
    return null;
  }
}

type ChartPoint = [number, number];

function nearestPrice(points: ChartPoint[], targetMs: number): number | null {
  if (points.length === 0) return null;
  let low = 0;
  let high = points.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const value = points[mid]![0];
    if (value <= targetMs) low = mid + 1;
    else high = mid - 1;
  }
  const candidate = points[Math.max(0, Math.min(points.length - 1, high))];
  if (!candidate) return null;
  // A price from another week is not "the price at the time"; say unavailable.
  if (Math.abs(candidate[0] - targetMs) > 48 * 60 * 60 * 1000) return null;
  return candidate[1];
}

/**
 * One call per listed coin for the whole window, not one per record.
 *
 * Naira is asked for first because CoinGecko supports it for historical
 * charts; the USD figure shown beside it is derived from the same naira quote.
 * If that request fails the USD chart is fetched instead and multiplied by the
 * current dollar rate.
 */
async function fetchListedQuotes(
  coinId: string,
  days: string[],
  ngnPerUsd: number | null,
): Promise<void> {
  const starts = days.map((day) => dayBounds(day).start);
  const ends = days.map((day) => dayBounds(day).end);
  const from = Math.min(...starts);
  const to = Math.max(...ends);

  let points: ChartPoint[] = [];
  let currency: "ngn" | "usd" = "ngn";
  try {
    const body = await coingeckoJson<{ prices?: ChartPoint[] }>(
      `/coins/${coinId}/market_chart/range?vs_currency=ngn&from=${from}&to=${to}`,
    );
    points = body.prices ?? [];
  } catch {
    currency = "usd";
  }

  if (points.length === 0) {
    try {
      const body = await coingeckoJson<{ prices?: ChartPoint[] }>(
        `/coins/${coinId}/market_chart/range?vs_currency=usd&from=${from}&to=${to}`,
      );
      points = body.prices ?? [];
      currency = "usd";
    } catch (error) {
      logger.warn(
        { coinId, error: error instanceof Error ? error.message : String(error) },
        "solana import: listed price history unavailable",
      );
    }
  }

  for (const day of days) {
    const key = `${coinId}:${day}`;
    if (priceCache.has(key)) continue;
    const { end } = dayBounds(day);
    // Chart points are milliseconds; dayBounds is in unix seconds.
    const price = nearestPrice(points, (end - 1) * 1000);
    if (price === null || !(price > 0)) {
      priceCache.set(key, null);
      continue;
    }
    if (currency === "ngn") {
      const ngn = price;
      const usd = ngnPerUsd && ngnPerUsd > 0 ? ngn / ngnPerUsd : null;
      priceCache.set(key, usd === null ? null : { ngn, usd, source: "coingecko-listed" });
    } else {
      const usd = price;
      const ngn = ngnPerUsd ? usd * ngnPerUsd : 0;
      priceCache.set(key, ngn > 0 ? { usd, ngn, source: "coingecko-listed" } : null);
    }
  }
}

/**
 * Onchain fallback for a token with no listed history: the day's OHLCV candle on
 * the Solana network, priced in USD, converted to naira at the current rate.
 */
async function fetchOnchainQuote(mint: string, day: string, ngnPerUsd: number | null): Promise<PriceQuote | null> {
  const { end } = dayBounds(day);
  try {
    const body = await coingeckoJson<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(
      `/onchain/networks/solana/tokens/${mint}/ohlcv/day?before_timestamp=${end}&limit=1&currency=usd`,
    );
    const candle = body.data?.attributes?.ohlcv_list?.[0];
    if (!candle || candle.length < 5) return null;
    const candleStart = Number(candle[0]);
    // The candle must be the day we asked for, not a week-stale neighbour.
    if (Math.abs(candleStart - (end - 86_400)) > 86_400) return null;
    const usd = Number(candle[4]);
    if (!(usd > 0) || !ngnPerUsd) return null;
    return { usd, ngn: usd * ngnPerUsd, source: "coingecko-onchain" };
  } catch {
    return null;
  }
}

export type PricingResult = {
  ngnPerUsd: number | null;
  unavailable: number;
};

/**
 * Prices every record in place, one token at a time, reporting progress.
 * Never guesses: a token with no quote stays null and is marked unavailable.
 */
export async function priceWalletRecords(
  records: WalletRecord[],
  onProgress: (done: number, total: number, priced: number) => void,
): Promise<PricingResult> {
  const ngnPerUsd = await getNairaPerUsd();
  const byMint = new Map<string, WalletRecord[]>();
  for (const record of records) {
    const group = byMint.get(record.tokenAddress);
    if (group) group.push(record);
    else byMint.set(record.tokenAddress, [record]);
  }

  let done = 0;
  let priced = 0;

  for (const [mint, group] of byMint) {
    const days = [...new Set(group.map((record) => dayKey(Date.parse(record.occurredAt))))];
    const coinId = mint === SOL_MINT ? "wrapped-solana" : await resolveCoinId(mint);

    if (coinId) {
      const missing = days.filter((day) => !priceCache.has(`${coinId}:${day}`));
      if (missing.length > 0) await fetchListedQuotes(coinId, missing, ngnPerUsd);
    }

    for (const day of days) {
      // A listed coin and the onchain candle share one cache key: whichever
      // answer is found first is the one both paths use.
      const key = `${mint}:${day}`;
      if (!priceCache.has(key)) {
        const listed = coinId ? priceCache.get(`${coinId}:${day}`) : undefined;
        const quote = listed ?? (await fetchOnchainQuote(mint, day, ngnPerUsd));
        priceCache.set(key, quote ?? null);
        if (listed) priceCache.set(key, listed);
      }
    }

    for (const record of group) {
      const day = dayKey(Date.parse(record.occurredAt));
      const quote = priceCache.get(`${mint}:${day}`) ?? null;
      if (quote) {
        record.priceUsd = quote.usd;
        record.priceNgn = quote.ngn;
        record.valueUsd = record.amount * quote.usd;
        record.valueNgn = record.amount * quote.ngn;
        record.priceAvailable = true;
        record.priceSource = quote.source;
        priced += 1;
      } else {
        record.priceAvailable = false;
      }
    }

    done += group.length;
    onProgress(done, records.length, priced);
  }

  return { ngnPerUsd, unavailable: records.length - priced };
}
