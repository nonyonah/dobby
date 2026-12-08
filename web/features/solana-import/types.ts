export type WalletRecordType = "received" | "sent" | "swap" | "yield";

export type WalletRecord = {
  id: string;
  signature: string;
  occurredAt: string;
  type: WalletRecordType;
  direction: "in" | "out";
  tokenAddress: string;
  symbol: string;
  name: string | null;
  amount: number;
  priceUsd: number | null;
  priceNgn: number | null;
  valueUsd: number | null;
  valueNgn: number | null;
  priceAvailable: boolean;
  priceSource: "coingecko-listed" | "coingecko-onchain" | null;
  categoryId: string | null;
  categoryName: string | null;
};

export type ImportSummary = {
  totalInNgn: number;
  totalOutNgn: number;
  yieldNgn: number;
  estimatedTaxNgn: number;
  stampDutyNgn: number;
  conversionsNgn: number;
  transactionCount: number;
  pricedCount: number;
  unavailableCount: number;
};

export type ImportResult = {
  address: string;
  windowStart: string;
  windowEnd: string;
  truncated: boolean;
  skipped: number;
  provider?: "helius" | "alchemy" | "public-rpc";
  ngnPerUsd: number | null;
  summary: ImportSummary;
  tax: {
    country: string;
    taxYear: number;
    taxYearLabel: string;
    taxableIncomeNgn: number;
    notes: string[];
    filingDeadline: string;
  };
  records: WalletRecord[];
  attribution: string;
};

export type ImportProgress = {
  stage: "transactions" | "metadata" | "pricing";
  message: string;
  done?: number;
  total?: number;
  fetched?: number;
};
