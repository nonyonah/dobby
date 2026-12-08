export type WalletRecord = {
  id: string;
  signature: string;
  occurredAt: string;
  type: "received" | "sent" | "swap" | "yield";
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

export type SolanaTaxResult = {
  walletId: string;
  address: string;
  provider?: "helius" | "alchemy" | "public-rpc";
  windowStart: string;
  windowEnd: string;
  ngnPerUsd: number | null;
  summary: {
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
