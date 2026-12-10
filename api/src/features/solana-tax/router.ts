import { Router } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { prisma } from "../../lib/prisma.js";
import { logger } from "../../lib/logger.js";
import { requireAuth } from "../../middleware/auth.js";
import { fetchWalletHistory, solanaHistoryProvider } from "./helius.js";
import { normalizeTransactions } from "./normalize.js";
import { priceWalletRecords } from "./coingecko.js";
import { estimateTaxFromYield, summarizeImport } from "./tax.js";
import { generateGatewaySummary } from "../../providers/ai-gateway.js";

export const solanaTaxRouter = Router();
solanaTaxRouter.use(requireAuth);

const HISTORY_DAYS = 365;

/**
 * Historical pricing and an advisory tax estimate for one connected Solana
 * wallet.
 *
 * This is the Connect wallet flow, not a separate import: the wallet already
 * exists as a WalletAccount, and this reads the same address through the
 * configured provider, prices the movements with CoinGecko, and maps them onto
 * the user's Dobby categories and the existing Nigeria tax module.
 */
solanaTaxRouter.get("/:walletId", async (req, res) => {
  const ownerClerkId = req.auth!.userId;
  const wallet = await prisma.walletAccount.findFirst({
    where: { id: req.params.walletId, ownerClerkId },
    select: { id: true, address: true, chain: true },
  });

  if (!wallet) {
    res.status(404).json({ error: { code: "WALLET_NOT_FOUND", message: "Wallet was not found." } });
    return;
  }
  if (wallet.chain !== "SOLANA") {
    res.status(400).json({ error: { code: "NOT_A_SOLANA_WALLET", message: "Historical tax pricing is only available for Solana wallets." } });
    return;
  }

  if (!env.COINGECKO_API_KEY) {
    res.status(503).json({
      error: {
        code: "COINGECKO_NOT_CONFIGURED",
        message: "Add COINGECKO_API_KEY to the API environment to price this wallet.",
      },
    });
    return;
  }

  try {
    const now = new Date();
    const windowStart = new Date(now.getTime() - HISTORY_DAYS * 24 * 60 * 60 * 1000);
    const history = await fetchWalletHistory(wallet.address, Math.floor(windowStart.getTime() / 1000), () => {});
    const { records } = normalizeTransactions(history.transactions, wallet.address, history.metadata);
    const pricing = await priceWalletRecords(records, () => {});
    const { summary, tax } = await summarizeImport(ownerClerkId, records);
    logger.info(
      {
        walletId: wallet.id,
        provider: solanaHistoryProvider(),
        records: records.length,
        priced: summary.pricedCount,
        unavailable: summary.unavailableCount,
        totalInNgn: summary.totalInNgn,
        totalOutNgn: summary.totalOutNgn,
      },
      "solana wallet priced",
    );

    res.json({
      data: {
        walletId: wallet.id,
        address: wallet.address,
        provider: solanaHistoryProvider(),
        windowStart: windowStart.toISOString(),
        windowEnd: now.toISOString(),
        ngnPerUsd: pricing.ngnPerUsd,
        summary,
        tax,
        coverage: history.coverage,
        records,
        attribution: "Data by Coingecko API",
      },
    });
  } catch (error) {
    logger.error(
      { error: error instanceof Error ? error.message : String(error), walletId: wallet.id },
      "solana tax pricing failed",
    );
    res.status(502).json({
      error: {
        code: "SOLANA_TAX_FAILED",
        message: error instanceof Error ? error.message : "Could not price this wallet right now.",
      },
    });
  }
});

const analysisSchema = z.object({
  totalInNgn: z.number().finite().min(0),
  totalOutNgn: z.number().finite().min(0),
  yieldNgn: z.number().finite().min(0),
  estimatedTaxNgn: z.number().finite().min(0),
  stampDutyNgn: z.number().finite().min(0),
  transactionCount: z.number().int().min(0),
  unavailableCount: z.number().int().min(0),
  taxYearLabel: z.string().trim().min(1).max(80),
  /**
   * What the figures actually cover. Without it the model describes a partial
   * read as a full year, which is the one thing a tax explanation must not do.
   */
  coverage: z
    .object({
      provider: z.enum(["helius", "alchemy", "public-rpc"]),
      fullHistory: z.boolean(),
      oldestAt: z.string().nullable(),
      truncated: z.boolean(),
      scanned: z.number().int().min(0),
      failed: z.number().int().min(0),
    })
    .optional(),
  tokens: z
    .array(
      z.object({
        symbol: z.string().trim().min(1).max(24),
        received: z.number().finite().min(0),
        sent: z.number().finite().min(0),
        valueNgn: z.number().finite().min(0),
        priced: z.boolean(),
      }),
    )
    .max(80)
    .default([]),
});

/** AI read of the priced wallet activity. The figures come from the panel. */
solanaTaxRouter.post("/analysis", async (req, res) => {
  const parsed = analysisSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "INVALID_ANALYSIS_INPUT", message: "Wallet analysis figures are invalid." } });
    return;
  }
  const input = parsed.data;
  const coverage = input.coverage;
  const reach =
    coverage && !coverage.fullHistory
      ? `This read came from a keyless Solana RPC, which only exposes recent history${
          coverage.oldestAt ? ` back to ${coverage.oldestAt.slice(0, 10)}` : ""
        }, and ${coverage.truncated ? "it stopped before the window start" : "it reached the window start"}. `
      : coverage?.truncated
        ? "This read stopped before the window start, so older movements are missing. "
        : "";
  const tokens = input.tokens.length
    ? input.tokens
        .map(
          (token) =>
            `${token.symbol} (received ${token.received}, sent ${token.sent}, ${
              token.priced ? `${token.valueNgn.toFixed(0)} NGN priced` : "no CoinGecko quote"
            })`,
        )
        .join("; ")
    : "none priced";
  const analysis = await generateGatewaySummary(
    `Analyze this Solana wallet for a user in Nigeria over the last 12 months. ` +
      `Period: ${input.taxYearLabel}. Total received: ${input.totalInNgn.toFixed(0)} NGN. ` +
      `Total sent: ${input.totalOutNgn.toFixed(0)} NGN. Yield / investment income: ${input.yieldNgn.toFixed(0)} NGN. ` +
      `Estimated tax: ${input.estimatedTaxNgn.toFixed(0)} NGN. Stamp-duty reference on conversions: ${input.stampDutyNgn.toFixed(0)} NGN. ` +
      `Priced movements: ${input.transactionCount}; unpriced movements: ${input.unavailableCount}. ` +
      reach +
      `Every token this wallet received or sent: ${tokens}. ` +
      `Write a detailed but concise analysis in three short sections: what came in, what went out, and what it means for tax. ` +
      `Mention every token in the list, including unpriced tokens. Call out the share of activity represented by yield, and note when unpriced movements limit the picture. ` +
      `Return plain text with short labeled lines, no markdown. ` +
      `Do not invent transactions or amounts. When the figures are zero, say plainly that no priced movement was found in the covered window instead of guessing at activity. ` +
      `This is an informational estimate, not tax advice.`,
  );
  const fallback =
    `Money in: ${input.totalInNgn.toFixed(0)} NGN across ${input.transactionCount} priced movements.\n` +
    `Money out: ${input.totalOutNgn.toFixed(0)} NGN, including ${input.stampDutyNgn.toFixed(0)} NGN of conversion activity.\n` +
    `Yield: ${input.yieldNgn.toFixed(0)} NGN of investment income.\n` +
    `Tax: ${input.estimatedTaxNgn.toFixed(0)} NGN estimated for ${input.taxYearLabel}.` +
    (input.unavailableCount > 0 ? ` ${input.unavailableCount} movements had no CoinGecko quote and are excluded.` : "");
  const narrative = analysis.trim() || fallback;
  logger.info({ tokens: input.tokens.length, analysisLength: narrative.length }, "solana wallet analysis generated");
  res.json({ data: { analysis: narrative } });
});

const estimateSchema = z.object({
  yieldNgn: z.number().finite().min(0).max(1_000_000_000_000),
});

/** Re-runs the Nigeria estimate after a user supplies a missing price. */
solanaTaxRouter.post("/estimate", async (req, res) => {
  const parsed = estimateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "INVALID_ESTIMATE_INPUT", message: "yieldNgn must be a positive number." } });
    return;
  }
  res.json({ data: await estimateTaxFromYield(req.auth!.userId, parsed.data.yieldNgn) });
});
