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
