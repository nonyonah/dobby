/** One priced movement of a token into or out of the imported wallet. */
export type WalletRecordType = "received" | "sent" | "swap" | "yield";

export type WalletRecord = {
  id: string;
  signature: string;
  /** ISO timestamp of the on-chain transaction. */
  occurredAt: string;
  type: WalletRecordType;
  /** Whether the token left the wallet (`out`) or arrived (`in`). */
  direction: "in" | "out";
  tokenAddress: string;
  symbol: string;
  name: string | null;
  /** UI amount, already divided by the token's decimals. */
  amount: number;
  /** Null when CoinGecko had no price for this token on this day. */
  priceUsd: number | null;
  priceNgn: number | null;
  valueUsd: number | null;
  valueNgn: number | null;
  priceAvailable: boolean;
  priceSource: "coingecko-listed" | "coingecko-onchain" | null;
  /** The user's own Dobby category this movement maps onto. */
  categoryId: string | null;
  categoryName: string | null;
};

/** The subset of a Helius enhanced transaction this feature reads. */
export type HeliusTokenTransfer = {
  fromUserAccount?: string | null;
  toUserAccount?: string | null;
  mint?: string | null;
  tokenAmount?: number | null;
  tokenStandard?: string | null;
};

export type HeliusNativeTransfer = {
  fromUserAccount?: string | null;
  toUserAccount?: string | null;
  amount?: number | null;
};

export type HeliusSwapToken = {
  userAccount?: string | null;
  mint?: string | null;
  rawTokenAmount?: { tokenAmount?: string | number | null; decimals?: number | null } | null;
  tokenAmount?: number | null;
};

export type HeliusTransaction = {
  signature: string;
  timestamp: number;
  type?: string | null;
  source?: string | null;
  description?: string | null;
  feePayer?: string | null;
  nativeTransfers?: HeliusNativeTransfer[] | null;
  tokenTransfers?: HeliusTokenTransfer[] | null;
  events?: {
    swap?: {
      nativeInput?: { account?: string | null; amount?: string | number | null } | null;
      nativeOutput?: { account?: string | null; amount?: string | number | null } | null;
      tokenInputs?: HeliusSwapToken[] | null;
      tokenOutputs?: HeliusSwapToken[] | null;
    } | null;
  } | null;
  transactionError?: unknown | null;
};

export type PriceQuote = {
  usd: number;
  ngn: number;
  source: "coingecko-listed" | "coingecko-onchain";
};

export type ImportProgress = {
  stage: "transactions" | "metadata" | "pricing";
  message: string;
  done?: number;
  total?: number;
};
