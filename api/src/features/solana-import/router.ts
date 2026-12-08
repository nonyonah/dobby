import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth.js";
import { logger } from "../../lib/logger.js";
import { fetchWalletHistory, missingSolanaImportKeys, solanaHistoryProvider, solanaImportConfigured } from "./helius.js";
import { normalizeTransactions } from "./normalize.js";
import { priceWalletRecords } from "./coingecko.js";
import { estimateTaxFromYield, summarizeImport } from "./tax.js";

export const solanaImportRouter = Router();
solanaImportRouter.use(requireAuth);

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const HISTORY_DAYS = 365;

const importSchema = z.object({
  address: z.string().trim().regex(ADDRESS, "Enter a valid Solana wallet address."),
});

/**
 * Streaming import.
 *
 * A year of a busy wallet is several Helius pages followed by a CoinGecko quote
 * for every token and day, which is far longer than a request should block a
 * spinner for. The route writes newline-delimited JSON so the page can show
 * real progress (transactions fetched, prices resolved) instead of a fake bar.
 */
solanaImportRouter.post("/preview", async (req, res) => {
  const parsed = importSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        code: "INVALID_WALLET_ADDRESS",
        message: parsed.error.issues[0]?.message ?? "Enter a valid Solana wallet address.",
      },
    });
    return;
  }

  if (!solanaImportConfigured()) {
    const missing = missingSolanaImportKeys();
    res.status(503).json({
      error: {
        code: "SOLANA_IMPORT_NOT_CONFIGURED",
        message: `Solana import needs ${missing.join(" and ")}. Add ${missing.length > 1 ? "them" : "it"} to api/.env and restart the API.`,
      },
    });
    return;
  }

  res.status(200);
  res.setHeader("content-type", "application/x-ndjson; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-accel-buffering", "no");
  res.flushHeaders();

  const send = (event: unknown) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`${JSON.stringify(event)}\n`);
  };

  const address = parsed.data.address;
  try {
    const now = new Date();
    const windowStart = new Date(now.getTime() - HISTORY_DAYS * 24 * 60 * 60 * 1000);
    const cutoffSeconds = Math.floor(windowStart.getTime() / 1000);

    send({ type: "progress", stage: "transactions", message: "Reading Solana history", fetched: 0 });

    const history = await fetchWalletHistory(address, cutoffSeconds, (fetched) => {
      send({ type: "progress", stage: "transactions", message: "Reading Solana history", fetched });
    });
    const { transactions, truncated, metadata } = history;
    const { records, skipped } = normalizeTransactions(transactions, address, metadata);

    send({
      type: "progress",
      stage: "pricing",
      message: "Pricing transactions with CoinGecko",
      done: 0,
      total: records.length,
    });

    const pricing = await priceWalletRecords(records, (done, total, priced) => {
      send({
        type: "progress",
        stage: "pricing",
        message: `Priced ${priced} of ${total} movements`,
        done,
        total,
      });
    });

    send({ type: "progress", stage: "pricing", message: "Applying Dobby categories and tax estimate", done: records.length, total: records.length });

    const { summary, tax } = await summarizeImport(req.auth!.userId, records);

    send({
      type: "result",
      data: {
        address,
        windowStart: windowStart.toISOString(),
        windowEnd: now.toISOString(),
        truncated,
        skipped,
        provider: solanaHistoryProvider(),
        ngnPerUsd: pricing.ngnPerUsd,
        summary,
        tax,
        records,
        attribution: "Data by Coingecko API",
      },
    });
  } catch (error) {
    logger.error(
      { error: error instanceof Error ? error.message : String(error) },
      "solana import failed",
    );
    send({
      type: "error",
      error: {
        code: "SOLANA_IMPORT_FAILED",
        message:
          error instanceof Error
            ? error.message
            : "Could not import this wallet. Check the address and try again.",
      },
    });
  } finally {
    if (!res.writableEnded) res.end();
  }
});

const estimateSchema = z.object({
  yieldNgn: z.number().finite().min(0).max(1_000_000_000_000),
});

/** Re-runs the same Nigeria estimate after a user types a missing price. */
solanaImportRouter.post("/estimate", async (req, res) => {
  const parsed = estimateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "INVALID_ESTIMATE_INPUT", message: "yieldNgn must be a positive number." } });
    return;
  }
  res.json({ data: await estimateTaxFromYield(req.auth!.userId, parsed.data.yieldNgn) });
});
