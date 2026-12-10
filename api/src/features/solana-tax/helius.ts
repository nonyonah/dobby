import { env } from "../../config/env.js";
import { logger } from "../../lib/logger.js";
import { alchemyConfigured, getSolanaWalletTransfers } from "../../providers/alchemy.js";
import type { BaseAssetTransfer } from "../../providers/alchemy.js";
import { SOL_MINT } from "./normalize.js";
import type { HeliusTransaction } from "./types.js";

const HELIUS_TX_BASE = "https://api.helius.xyz/v0/addresses";

/**
 * Keyless Solana RPCs, best first.
 *
 * The official endpoint meters aggressively — a wallet with a few hundred
 * transactions trips it partway through a read, and the old reader swallowed
 * those failures as "no transaction". PublicNode answers the same calls with a
 * far higher ceiling, so it leads and the official endpoint stays as the last
 * resort.
 */
const PUBLIC_RPC_ENDPOINTS = [
  env.SOLANA_PUBLIC_RPC_URL ?? "https://solana-rpc.publicnode.com",
  "https://api.mainnet-beta.solana.com",
];
/** How many signatures a keyless read will fetch transactions for. */
const PUBLIC_HISTORY_LIMIT = 500;
/** Wall-clock budget for those fetches, so one slow wallet cannot stall the page. */
const PUBLIC_FETCH_BUDGET_MS = 45_000;
/**
 * SOL below this is transaction fee, not a movement. A signature costs 5,000
 * lamports, so a transaction that only moved SOL around inside one account
 * (or only paid a fee) must not appear as money sent.
 */
const FEE_DUST_SOL = 1e-6;

export class SolanaImportConfigError extends Error {
  readonly code = "SOLANA_IMPORT_NOT_CONFIGURED";
}

/** CoinGecko is the only hard requirement; history has three providers. */
export function solanaImportConfigured(): boolean {
  return Boolean(env.COINGECKO_API_KEY);
}

export function missingSolanaImportKeys(): string[] {
  return env.COINGECKO_API_KEY ? [] : ["COINGECKO_API_KEY"];
}

/** Which provider will serve a wallet's parsed history right now. */
export function solanaHistoryProvider(): "helius" | "alchemy" | "public-rpc" {
  if (env.SOLANA_RPC_KEY) return "helius";
  if (alchemyConfigured("solana")) return "alchemy";
  return "public-rpc";
}

export type HistoryCoverage = {
  provider: "helius" | "alchemy" | "public-rpc";
  /** True when the provider can serve a full year instead of a recent slice. */
  fullHistory: boolean;
  /** The oldest transaction actually read, or null when there were none. */
  oldestAt: string | null;
  /** True when the read stopped short of the requested window start. */
  truncated: boolean;
  /** Transactions read from the provider. */
  scanned: number;
  /** Transactions the provider refused; their amounts are missing from totals. */
  failed: number;
};

export type WalletHistory = {
  transactions: HeliusTransaction[];
  metadata: Map<string, { symbol: string; name: string }>;
  coverage: HistoryCoverage;
};

function coverageFor(
  provider: HistoryCoverage["provider"],
  transactions: HeliusTransaction[],
  options: { fullHistory: boolean; truncated: boolean; scanned?: number; failed?: number },
): HistoryCoverage {
  const oldest = transactions.reduce<number | null>(
    (value, transaction) => (value === null || transaction.timestamp < value ? transaction.timestamp : value),
    null,
  );
  return {
    provider,
    fullHistory: options.fullHistory,
    oldestAt: oldest === null ? null : new Date(oldest * 1000).toISOString(),
    truncated: options.truncated,
    scanned: options.scanned ?? transactions.length,
    failed: options.failed ?? 0,
  };
}

/**
 * Helius' Enhanced Transactions endpoint, newest first.
 *
 * `token-accounts=balanceChanged` is what makes incoming SPL transfers show up:
 * they often touch the wallet's associated token account rather than its pubkey,
 * and the default (`none`) silently omits them. `gte-time` bounds the whole
 * crawl to the last twelve months so an active wallet does not page through
 * years of history.
 */
async function fetchTransactionPage(address: string, before: string | undefined, gteTime: number): Promise<HeliusTransaction[]> {
  const url = new URL(`${HELIUS_TX_BASE}/${address}/transactions`);
  url.searchParams.set("api-key", env.SOLANA_RPC_KEY!);
  url.searchParams.set("limit", "100");
  url.searchParams.set("token-accounts", "balanceChanged");
  url.searchParams.set("gte-time", String(gteTime));
  if (before) url.searchParams.set("before-signature", before);

  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Helius returned ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
  }
  const body = (await response.json()) as unknown;
  if (!Array.isArray(body)) throw new Error("Helius returned an unexpected transaction payload.");
  return body as HeliusTransaction[];
}

async function fetchHeliusHistory(
  address: string,
  cutoffSeconds: number,
  onPage: (fetched: number) => void,
): Promise<HeliusTransaction[]> {
  const transactions: HeliusTransaction[] = [];
  let before: string | undefined;
  let pages = 0;

  while (pages < 25) {
    const page = await fetchTransactionPage(address, before, cutoffSeconds);
    if (page.length === 0) break;

    for (const item of page) {
      if (typeof item.timestamp !== "number" || item.timestamp < cutoffSeconds) continue;
      transactions.push(item);
    }
    onPage(transactions.length);

    if (page.length < 100) break;
    before = page[page.length - 1]?.signature;
    if (!before) break;
    pages += 1;
  }

  return transactions;
}

/**
 * Alchemy's transfer history mapped into the enhanced-transaction shape the
 * normaliser reads.
 *
 * Alchemy gives one row per transfer rather than one per transaction, so a swap
 * arrives as separate legs without swap metadata. That is honest at this layer:
 * the legs are still priced correctly, they just keep their `received`/`sent`
 * type instead of being merged into a swap.
 */
function transfersToTransactions(transfers: BaseAssetTransfer[], cutoffSeconds: number): {
  transactions: HeliusTransaction[];
  metadata: Map<string, { symbol: string; name: string }>;
} {
  const metadata = new Map<string, { symbol: string; name: string }>();
  const bySignature = new Map<string, HeliusTransaction>();

  for (const transfer of transfers) {
    const timestamp = Number(transfer.metadata?.blockTimestamp ?? 0);
    if (!Number.isFinite(timestamp) || timestamp < cutoffSeconds) continue;
    const mint = transfer.rawContract?.address;
    const amount = Number(transfer.value ?? 0);
    if (!(amount > 0) || !transfer.hash) continue;
    if (mint && transfer.asset) metadata.set(mint, { symbol: transfer.asset, name: transfer.asset });

    let tx = bySignature.get(transfer.hash);
    if (!tx) {
      tx = {
        signature: transfer.hash,
        timestamp,
        type: "TRANSFER",
        source: null,
        description: null,
        nativeTransfers: [],
        tokenTransfers: [],
      };
      bySignature.set(transfer.hash, tx);
    }

    if (mint) {
      tx.tokenTransfers!.push({
        fromUserAccount: transfer.from,
        toUserAccount: transfer.to,
        mint,
        tokenAmount: amount,
      });
    } else {
      tx.nativeTransfers!.push({
        fromUserAccount: transfer.from,
        toUserAccount: transfer.to,
        amount: amount * 1e9,
      });
    }
  }

  // One Alchemy transaction carries a leg per transfer. A transaction with
  // both an inflow and an outflow is a swap, and grouping first is what lets
  // the normaliser label both legs as such.
  for (const tx of bySignature.values()) {
    const legs = [...(tx.tokenTransfers ?? []), ...(tx.nativeTransfers ?? [])];
    const hasIn = legs.some((leg) => Boolean(leg.toUserAccount));
    const hasOut = legs.some((leg) => Boolean(leg.fromUserAccount));
    if (hasIn && hasOut && (tx.tokenTransfers?.length ?? 0) + (tx.nativeTransfers?.length ?? 0) > 1) {
      tx.type = "SWAP";
    }
  }

  return { transactions: [...bySignature.values()], metadata };
}

type RpcAccountKey = string | { pubkey?: string; signer?: boolean; writable?: boolean };
type RpcTokenBalance = { accountIndex: number; mint: string; owner?: string; uiTokenAmount?: { uiAmount?: number | null; uiAmountString?: string } };
type RpcTransaction = {
  blockTime?: number | null;
  meta?: {
    err?: unknown;
    /** Signature fee in lamports. Charged to the fee payer, not a transfer. */
    fee?: number;
    preBalances?: number[];
    postBalances?: number[];
    preTokenBalances?: RpcTokenBalance[];
    postTokenBalances?: RpcTokenBalance[];
    logMessages?: string[];
  } | null;
  transaction?: {
    message?: {
      accountKeys?: RpcAccountKey[];
      instructions?: Array<{ programId?: string; program?: string }>;
      innerInstructions?: Array<{ instructions?: Array<{ programId?: string; program?: string }> }>;
    };
  };
};

let rpcId = 0;
let rpcEndpoint = 0;

/**
 * One JSON-RPC call, retried across the endpoint list.
 *
 * A 429 is the normal answer from a public endpoint under load, not a fact
 * about the wallet. Retrying on it is the difference between "this wallet has
 * 10 transactions" and the 500 it actually has.
 */
async function publicRpc<T>(method: string, params: unknown[]): Promise<T> {
  let lastError: Error = new Error("Solana RPC request failed.");
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const endpoint = PUBLIC_RPC_ENDPOINTS[(rpcEndpoint + attempt) % PUBLIC_RPC_ENDPOINTS.length]!;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: (rpcId += 1), method, params }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        lastError = new Error(`Solana RPC returned ${response.status}`);
        if (response.status === 429 || response.status >= 500) {
          await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempt));
          continue;
        }
        throw lastError;
      }
      const body = (await response.json()) as { result?: T; error?: { message?: string }; id?: number };
      if (body.error) {
        lastError = new Error(body.error.message ?? "Solana RPC request failed.");
        await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempt));
        continue;
      }
      if (body.result === undefined) throw new Error("Solana RPC returned no result.");
      rpcEndpoint = (rpcEndpoint + attempt) % PUBLIC_RPC_ENDPOINTS.length;
      return body.result;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempt));
    }
  }
  throw lastError;
}

const YIELD_PROGRAMS = new Set([
  "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD", // Marinade
  "Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb", // Jito stake pool
  "So1endDq2YkqhipRh3WViPa8hdiSpxWy6z3Z6tMCpAo", // Solend
  "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD", // Kamino lend
  "MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA", // MarginFi
]);

/** The wallet's SOL and SPL deltas in one parsed transaction. */
function parsedTransactionToHelius(signature: string, tx: RpcTransaction, wallet: string): HeliusTransaction | null {
  if (tx.meta?.err || typeof tx.blockTime !== "number") return null;
  const keys = (tx.transaction?.message?.accountKeys ?? []).map((key) => (typeof key === "string" ? key : key.pubkey ?? ""));
  const index = keys.indexOf(wallet);

  const feePayer = typeof keys[0] === "string" ? keys[0] : "";
  const feeSol = feePayer === wallet ? Number(tx.meta?.fee ?? 0) / 1e9 : 0;

  const nativeTransfers: NonNullable<HeliusTransaction["nativeTransfers"]> = [];
  if (index >= 0) {
    const pre = tx.meta?.preBalances?.[index];
    const post = tx.meta?.postBalances?.[index];
    if (typeof pre === "number" && typeof post === "number") {
      // Paying the fee is not a transfer. Without this every signature a
      // wallet approves — including the spam and bot traffic that dominates an
      // active address — became a "sent" row worth one kobo.
      const delta = (post - pre) / 1e9 + feeSol;
      if (Math.abs(delta) > FEE_DUST_SOL) {
        nativeTransfers.push(
          delta > 0
            ? { fromUserAccount: "", toUserAccount: wallet, amount: Math.abs(delta) * 1e9 }
            : { fromUserAccount: wallet, toUserAccount: "", amount: Math.abs(delta) * 1e9 },
        );
      }
    }
  }

  const tokenDeltas = new Map<string, number>();
  const bumpToken = (balances: RpcTokenBalance[] | undefined, sign: 1 | -1) => {
    for (const balance of balances ?? []) {
      if (balance.owner !== wallet) continue;
      const amount = Number(balance.uiTokenAmount?.uiAmount ?? balance.uiTokenAmount?.uiAmountString ?? 0);
      if (!Number.isFinite(amount)) continue;
      tokenDeltas.set(balance.mint, (tokenDeltas.get(balance.mint) ?? 0) + sign * amount);
    }
  };
  bumpToken(tx.meta?.preTokenBalances, -1);
  bumpToken(tx.meta?.postTokenBalances, 1);

  const tokenTransfers: NonNullable<HeliusTransaction["tokenTransfers"]> = [];
  for (const [mint, delta] of tokenDeltas) {
    if (Math.abs(delta) <= 1e-9) continue;
    tokenTransfers.push(
      delta > 0
        ? { fromUserAccount: "", toUserAccount: wallet, mint, tokenAmount: Math.abs(delta) }
        : { fromUserAccount: wallet, toUserAccount: "", mint, tokenAmount: Math.abs(delta) },
    );
  }

  if (nativeTransfers.length === 0 && tokenTransfers.length === 0) return null;

  const programIds = new Set<string>();
  for (const instruction of tx.transaction?.message?.instructions ?? []) {
    const id = instruction.programId ?? instruction.program;
    if (id) programIds.add(id);
  }
  for (const inner of tx.transaction?.message?.innerInstructions ?? []) {
    for (const instruction of inner.instructions ?? []) {
      const id = instruction.programId ?? instruction.program;
      if (id) programIds.add(id);
    }
  }
  const yieldProgram = [...programIds].find((id) => YIELD_PROGRAMS.has(id));

  return {
    signature,
    timestamp: tx.blockTime,
    type: tokenTransfers.length > 1 && tokenDeltas.size > 1 ? "SWAP" : "TRANSFER",
    source: yieldProgram ? "MARINADE" : null,
    description: null,
    nativeTransfers,
    tokenTransfers,
  };
}

/**
 * Keyless fallback: Solana's public RPC with `jsonParsed` transactions.
 *
 * It is deliberately capped: the public endpoint allows a handful of requests a
 * second and every signature needs its own call, so this reads the newest
 * capped window rather than pretending to be a full-history provider.
 */
type PublicRpcHistory = {
  transactions: HeliusTransaction[];
  scanned: number;
  failed: number;
  /** True only when the walk reached the window start and read every signature it found. */
  complete: boolean;
};

async function fetchPublicRpcHistory(
  address: string,
  cutoffSeconds: number,
  onPage: (fetched: number) => void,
): Promise<PublicRpcHistory> {
  const signatures: Array<{ signature: string; blockTime?: number | null }> = [];
  let before: string | undefined;
  let reachedCutoff = false;

  while (signatures.length < PUBLIC_HISTORY_LIMIT) {
    const page = await publicRpc<Array<{ signature: string; blockTime?: number | null }>>("getSignaturesForAddress", [
      address,
      { limit: 1000, ...(before ? { before } : {}) },
    ]);
    if (!page || page.length === 0) break;
    for (const entry of page) {
      if (typeof entry.blockTime !== "number" || entry.blockTime < cutoffSeconds) continue;
      signatures.push(entry);
      if (signatures.length >= PUBLIC_HISTORY_LIMIT) break;
    }
    const oldest = page[page.length - 1];
    if (!oldest || (typeof oldest.blockTime === "number" && oldest.blockTime < cutoffSeconds)) {
      reachedCutoff = true;
      break;
    }
    if (page.length < 1000) {
      reachedCutoff = true;
      break;
    }
    before = oldest.signature;
  }

  const startedAt = Date.now();
  const transactions: HeliusTransaction[] = [];
  let scanned = 0;
  let failed = 0;
  let exhausted = false;

  for (let index = 0; index < signatures.length; index += 8) {
    if (Date.now() - startedAt > PUBLIC_FETCH_BUDGET_MS) {
      exhausted = true;
      break;
    }
    const chunk = signatures.slice(index, index + 8);
    const settled = await Promise.allSettled(
      chunk.map(async (entry) => {
        const tx = await publicRpc<RpcTransaction>("getTransaction", [
          entry.signature,
          { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" },
        ]);
        scanned += 1;
        return parsedTransactionToHelius(entry.signature, tx, address);
      }),
    );
    for (const result of settled) {
      if (result.status === "rejected") {
        // Counted, never hidden: a dropped transaction is a hole in the totals
        // and the caller has to be able to say so.
        failed += 1;
        continue;
      }
      if (result.value) transactions.push(result.value);
    }
    onPage(transactions.length);
  }

  return {
    transactions,
    scanned,
    failed,
    complete: reachedCutoff && !exhausted && failed === 0 && signatures.length < PUBLIC_HISTORY_LIMIT,
  };
}

export async function fetchWalletHistory(
  address: string,
  cutoffSeconds: number,
  onPage: (fetched: number) => void,
): Promise<WalletHistory> {
  const provider = solanaHistoryProvider();

  if (provider === "helius") {
    const transactions = await fetchHeliusHistory(address, cutoffSeconds, onPage);
    const mints = [
      ...new Set(
        transactions.flatMap((tx) =>
          (tx.tokenTransfers ?? []).map((transfer) => transfer.mint).filter((mint): mint is string => Boolean(mint)),
        ),
      ),
    ];
    return {
      transactions,
      metadata: await resolveTokenMetadata(mints),
      coverage: coverageFor(provider, transactions, { fullHistory: true, truncated: transactions.length >= 2_500 }),
    };
  }

  if (provider === "alchemy") {
    const transfers = await getSolanaWalletTransfers(address);
    const { transactions, metadata } = transfersToTransactions(transfers, cutoffSeconds);
    if (transactions.length > 0) {
      onPage(transactions.length);
      return {
        transactions,
        metadata,
        coverage: coverageFor(provider, transactions, { fullHistory: true, truncated: false }),
      };
    }
    // A configured key does not guarantee Solana is enabled on the Alchemy
    // app. The provider reports that as an empty page, which used to leave the
    // wallet with no history at all; read the same address over public RPC.
    logger.warn({ address }, "solana history: Alchemy returned no transfers; falling back to public RPC");
  }

  const history = await fetchPublicRpcHistory(address, cutoffSeconds, onPage);
  const mints = [
    ...new Set(
      history.transactions.flatMap((tx) =>
        (tx.tokenTransfers ?? []).map((transfer) => transfer.mint).filter((mint): mint is string => Boolean(mint)),
      ),
    ),
  ];
  return {
    transactions: history.transactions,
    metadata: await resolveTokenMetadata(mints),
    coverage: coverageFor("public-rpc", history.transactions, {
      fullHistory: false,
      truncated: !history.complete,
      scanned: history.scanned,
      failed: history.failed,
    }),
  };
}

/**
 * The same history in the transfer shape the wallet page renders. Used by the
 * wallet summary, which used to go straight to Alchemy and show "no activity"
 * whenever Solana was disabled on the app.
 */
export async function fetchSolanaTransfers(
  address: string,
  cutoffSeconds: number,
): Promise<{ transfers: BaseAssetTransfer[]; provider: HistoryCoverage["provider"] }> {
  const history = await fetchWalletHistory(address, cutoffSeconds, () => {});
  const transfers: BaseAssetTransfer[] = [];

  for (const transaction of history.transactions) {
    for (const transfer of transaction.tokenTransfers ?? []) {
      const mint = transfer.mint ?? "";
      const value = Number(transfer.tokenAmount ?? 0);
      if (!mint || !(value > 0)) continue;
      const known = history.metadata.get(mint);
      transfers.push({
        hash: transaction.signature,
        from: transfer.fromUserAccount || "",
        to: transfer.toUserAccount || "",
        value,
        asset: known?.symbol ?? `${mint.slice(0, 4)}…${mint.slice(-4)}`,
        rawContract: { address: mint },
        metadata: { blockTimestamp: transaction.timestamp },
      });
    }
    for (const transfer of transaction.nativeTransfers ?? []) {
      const value = Number(transfer.amount ?? 0) / 1e9;
      if (!(value > 0)) continue;
      transfers.push({
        hash: transaction.signature,
        from: transfer.fromUserAccount || "",
        to: transfer.toUserAccount || "",
        value,
        asset: "SOL",
        rawContract: { address: SOL_MINT },
        metadata: { blockTimestamp: transaction.timestamp },
      });
    }
  }

  return { transfers, provider: history.coverage.provider };
}

type DasAsset = {
  id: string;
  content?: { metadata?: { name?: string | null; symbol?: string | null } | null } | null;
  token_info?: { symbol?: string | null; decimals?: number | null } | null;
};

const KNOWN_TOKENS: Record<string, { symbol: string; name: string }> = {
  So11111111111111111111111111111111111111112: { symbol: "SOL", name: "Solana" },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: "USDC", name: "USD Coin" },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: "USDT", name: "Tether" },
};

/**
 * Token symbols from Helius' Digital Asset Standard batch lookup.
 *
 * Enhanced transactions carry a mint but not its ticker, and a long-tail token
 * with no ticker would otherwise reach CoinGecko and the UI as a base58 blob.
 * A failed lookup is not fatal: the records keep their mint and show a short
 * address instead.
 */
export async function resolveTokenMetadata(mints: string[]): Promise<Map<string, { symbol: string; name: string }>> {
  const metadata = new Map<string, { symbol: string; name: string }>();
  for (const [mint, known] of Object.entries(KNOWN_TOKENS)) {
    if (mints.includes(mint)) metadata.set(mint, known);
  }

  const unresolved = mints.filter((mint) => !metadata.has(mint));
  if (unresolved.length === 0 || !env.SOLANA_RPC_KEY) return metadata;

  for (let index = 0; index < unresolved.length; index += 100) {
    const chunk = unresolved.slice(index, index + 100);
    try {
      const response = await fetch(`https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(env.SOLANA_RPC_KEY)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "dobby-solana-import",
          method: "getAssetBatch",
          params: { ids: chunk },
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Helius DAS returned ${response.status}`);
      const body = (await response.json()) as { result?: DasAsset[] | null };
      for (const asset of body.result ?? []) {
        const symbol = asset.token_info?.symbol ?? asset.content?.metadata?.symbol;
        const name = asset.content?.metadata?.name ?? asset.token_info?.symbol;
        if (symbol) metadata.set(asset.id, { symbol, name: name ?? symbol });
      }
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error), count: chunk.length },
        "solana import: token metadata lookup failed",
      );
    }
  }

  return metadata;
}
