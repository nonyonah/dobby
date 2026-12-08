import { prisma } from "../../lib/prisma.js";
import { nigeriaRules } from "../../tax/nigeria.js";
import type { TaxTransaction } from "../../tax/types.js";
import type { WalletRecord } from "./types.js";

/** The Dobby category each kind of wallet movement lands in. */
const CATEGORY_NAMES = {
  received: "Stablecoin purchase",
  sent: "Stablecoin cash-out",
  swapIn: "Stablecoin purchase",
  swapOut: "Stablecoin cash-out",
  yield: "Yield / investment income",
} as const;

type CategoryRow = { id: string; name: string };

function categoryFor(record: WalletRecord, byName: Map<string, CategoryRow>): CategoryRow | null {
  let name: string;
  if (record.type === "yield") name = CATEGORY_NAMES.yield;
  else if (record.type === "swap") name = record.direction === "in" ? CATEGORY_NAMES.swapIn : CATEGORY_NAMES.swapOut;
  else if (record.type === "received") name = CATEGORY_NAMES.received;
  else name = CATEGORY_NAMES.sent;

  return byName.get(name.toLowerCase()) ?? byName.get("other") ?? byName.get("uncategorized") ?? null;
}

/**
 * Maps every record onto the user's existing categories and computes the
 * advisory Nigeria estimate with the same module the Tax tab uses.
 *
 * Only yield is a taxable receipt. Incoming token transfers are treated the
 * way Dobby already treats a stablecoin purchase — the user's own asset
 * arriving, not income — and conversions are transfers whose 1.5% stamp duty
 * is stated separately rather than added to the tax figure.
 */
export async function summarizeImport(ownerClerkId: string, records: WalletRecord[]) {
  const [categories, profile] = await Promise.all([
    prisma.category.findMany({ where: { ownerClerkId }, select: { id: true, name: true } }),
    prisma.taxProfile.findUnique({
      where: { ownerClerkId },
      select: { country: true, taxYear: true, deductionsCaptured: true },
    }),
  ]);

  const byName = new Map(categories.map((category) => [category.name.trim().toLowerCase(), category]));
  for (const record of records) {
    const category = categoryFor(record, byName);
    record.categoryId = category?.id ?? null;
    record.categoryName = category?.name ?? null;
  }

  let totalInNgn = 0;
  let totalOutNgn = 0;
  let yieldNgn = 0;
  let conversionsNgn = 0;

  for (const record of records) {
    if (!record.priceAvailable || record.valueNgn === null) continue;
    if (record.direction === "out") {
      totalOutNgn += record.valueNgn;
      if (record.type === "swap") conversionsNgn += record.valueNgn;
    } else {
      totalInNgn += record.valueNgn;
      if (record.type === "yield") yieldNgn += record.valueNgn;
    }
  }

  const taxYear = profile?.taxYear ?? new Date().getUTCFullYear();
  const deductions =
    !profile || profile.country === "NIGERIA"
      ? ((profile?.deductionsCaptured as Record<string, unknown> | null) ?? {})
      : {};

  // Yield is the only receipt this import recognises as income; everything else
  // is a transfer of the user's own assets.
  const transactions: TaxTransaction[] = yieldNgn > 0 ? [{ type: "INCOME", amount: yieldNgn, isTaxable: true }] : [];
  for (const record of records) {
    if (!record.priceAvailable || record.valueNgn === null || record.type === "yield") continue;
    transactions.push({ type: "TRANSFER", amount: record.valueNgn, isTaxable: false });
  }

  const estimate = nigeriaRules.calculate({
    taxYear,
    transactions,
    deductions,
    inputs: {},
    now: new Date(),
  });

  return {
    summary: {
      totalInNgn,
      totalOutNgn,
      yieldNgn,
      estimatedTaxNgn: estimate.estimatedTaxOwed,
      stampDutyNgn: conversionsNgn * 0.015,
      conversionsNgn,
      transactionCount: records.length,
      pricedCount: records.filter((record) => record.priceAvailable).length,
      unavailableCount: records.filter((record) => !record.priceAvailable).length,
    },
    tax: {
      country: "NIGERIA" as const,
      taxYear,
      taxYearLabel: estimate.taxYearLabel,
      taxableIncomeNgn: estimate.taxableIncome,
      notes: estimate.notes,
      filingDeadline: estimate.filingDeadline,
    },
  };
}

/** Re-estimates the advisory tax after a user supplies a missing price. */
export async function estimateTaxFromYield(ownerClerkId: string, yieldNgn: number) {
  const profile = await prisma.taxProfile.findUnique({
    where: { ownerClerkId },
    select: { taxYear: true, deductionsCaptured: true },
  });
  const estimate = nigeriaRules.calculate({
    taxYear: profile?.taxYear ?? new Date().getUTCFullYear(),
    transactions: yieldNgn > 0 ? [{ type: "INCOME", amount: yieldNgn, isTaxable: true }] : [],
    deductions: (profile?.deductionsCaptured as Record<string, unknown> | null) ?? {},
    inputs: {},
    now: new Date(),
  });
  return { estimatedTaxNgn: estimate.estimatedTaxOwed, taxableIncomeNgn: estimate.taxableIncome };
}
