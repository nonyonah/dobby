import type { HeliusTransaction, WalletRecord, WalletRecordType } from "./types.js";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
const LAMPORTS_PER_SOL = 1_000_000_000;

/** Tickers every Solana wallet sees, available even without a metadata lookup. */
const COMMON_TOKENS: Record<string, { symbol: string; name: string }> = {
  [SOL_MINT]: { symbol: "SOL", name: "Solana" },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: "USDC", name: "USD Coin" },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: "USDT", name: "Tether" },
};
const MIN_AMOUNT = 1e-9;

/** Helius sources that are reward/yield programmes rather than trades. */
const YIELD_SOURCES = new Set(["MARINADE", "JITO", "SOLEND", "KAMINO", "MARGINFI", "STAKE_PROGRAM"]);
const YIELD_TEXT = /(reward|yield|stak(e|ing)|claim)/i;

function isYieldTransaction(tx: HeliusTransaction): boolean {
  if (tx.type === "SWAP") return false;
  if (tx.source && YIELD_SOURCES.has(tx.source)) return true;
  return Boolean(tx.description && YIELD_TEXT.test(tx.description));
}

function shortMint(mint: string): string {
  return `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

type PackedLeg = { mint: string; amount: number; direction: "in" | "out" };

function packLegs(tx: HeliusTransaction, wallet: string): PackedLeg[] {
  const legs = new Map<string, PackedLeg>();
  const add = (mint: string | null | undefined, amount: number, direction: "in" | "out") => {
    if (!mint || !Number.isFinite(amount) || amount <= MIN_AMOUNT) return;
    const key = `${mint}:${direction}`;
    const existing = legs.get(key);
    if (existing) existing.amount += amount;
    else legs.set(key, { mint, amount, direction });
  };

  const swap = tx.events?.swap;
  if (swap) {
    // A swap event is the authoritative account of what moved: the inputs are
    // what the wallet gave up and the outputs are what it received.
    for (const token of swap.tokenInputs ?? []) {
      if (token.userAccount && token.userAccount !== wallet) continue;
      const raw = Number(token.rawTokenAmount?.tokenAmount ?? token.tokenAmount ?? 0);
      const decimals = Number(token.rawTokenAmount?.decimals ?? 0);
      if (!Number.isFinite(raw)) continue;
      add(token.mint, raw / 10 ** decimals, "out");
    }
    for (const token of swap.tokenOutputs ?? []) {
      if (token.userAccount && token.userAccount !== wallet) continue;
      const raw = Number(token.rawTokenAmount?.tokenAmount ?? token.tokenAmount ?? 0);
      const decimals = Number(token.rawTokenAmount?.decimals ?? 0);
      if (!Number.isFinite(raw)) continue;
      add(token.mint, raw / 10 ** decimals, "in");
    }
    if (swap.nativeInput && (!swap.nativeInput.account || swap.nativeInput.account === wallet)) {
      add(SOL_MINT, Number(swap.nativeInput.amount ?? 0) / LAMPORTS_PER_SOL, "out");
    }
    if (swap.nativeOutput && (!swap.nativeOutput.account || swap.nativeOutput.account === wallet)) {
      add(SOL_MINT, Number(swap.nativeOutput.amount ?? 0) / LAMPORTS_PER_SOL, "in");
    }
    if (legs.size > 0) return [...legs.values()];
  }

  const deltas = new Map<string, number>();
  const bump = (mint: string, amount: number) => {
    if (!Number.isFinite(amount)) return;
    deltas.set(mint, (deltas.get(mint) ?? 0) + amount);
  };

  for (const transfer of tx.tokenTransfers ?? []) {
    const amount = Number(transfer.tokenAmount ?? 0);
    if (transfer.toUserAccount === wallet) bump(transfer.mint ?? "", amount);
    if (transfer.fromUserAccount === wallet) bump(transfer.mint ?? "", -amount);
  }
  for (const transfer of tx.nativeTransfers ?? []) {
    const amount = Number(transfer.amount ?? 0) / LAMPORTS_PER_SOL;
    if (transfer.toUserAccount === wallet) bump(SOL_MINT, amount);
    if (transfer.fromUserAccount === wallet) bump(SOL_MINT, -amount);
  }

  for (const [mint, delta] of deltas) {
    if (!mint || Math.abs(delta) <= MIN_AMOUNT) continue;
    add(mint, Math.abs(delta), delta > 0 ? "in" : "out");
  }
  return [...legs.values()];
}

/**
 * Turns Helius' parsed transactions into one simple record per token movement.
 *
 * A swap becomes two legs — the token given up and the token received — because
 * each leg has its own price and only priced legs can be summed into the
 * naira totals. The two share a signature, so the UI can still read them as one
 * event if it wants to.
 */
export function normalizeTransactions(
  transactions: HeliusTransaction[],
  wallet: string,
  tokenMetadata: Map<string, { symbol: string; name: string }>,
): { records: WalletRecord[]; skipped: number } {
  const records: WalletRecord[] = [];
  let skipped = 0;

  for (const tx of transactions) {
    if (tx.transactionError) {
      skipped += 1;
      continue;
    }
    const legs = packLegs(tx, wallet);
    if (legs.length === 0) {
      skipped += 1;
      continue;
    }

    const isSwap = tx.type === "SWAP" || Boolean(tx.events?.swap);
    const yieldTx = isYieldTransaction(tx);
    const occurredAt = new Date(tx.timestamp * 1000).toISOString();

    for (const leg of legs) {
      const known = tokenMetadata.get(leg.mint) ?? COMMON_TOKENS[leg.mint];
      const fallbackSymbol = shortMint(leg.mint);
      let type: WalletRecordType;
      if (isSwap) type = "swap";
      else if (leg.direction === "in") type = yieldTx ? "yield" : "received";
      else type = "sent";

      records.push({
        id: `${tx.signature}:${leg.mint}:${leg.direction}`,
        signature: tx.signature,
        occurredAt,
        type,
        direction: leg.direction,
        tokenAddress: leg.mint,
        symbol: known?.symbol ?? fallbackSymbol,
        name: known?.name ?? null,
        amount: Number(leg.amount.toFixed(9)),
        priceUsd: null,
        priceNgn: null,
        valueUsd: null,
        valueNgn: null,
        priceAvailable: false,
        priceSource: null,
        categoryId: null,
        categoryName: null,
      });
    }
  }

  records.sort((a, b) => (a.occurredAt < b.occurredAt ? 1 : -1));
  return { records, skipped };
}
