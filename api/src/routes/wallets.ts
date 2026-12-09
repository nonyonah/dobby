import { Router } from "express";
import { Chain } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { syncWalletTransfers, syncWallets } from "../stablecoin/wallet-sync.js";
import { detectStablecoinEvents } from "../stablecoin/detect.js";
import { getBlockscoutAddressSummary } from "../lib/blockscout.js";
import { alchemyConfigured, getBaseWalletTransfers } from "../providers/alchemy.js";
import { fetchSolanaTransfers } from "../features/solana-tax/helius.js";
import { requireAuth } from "../middleware/auth.js";
import { assertWalletCapacity } from "../middleware/plan.js";

export const walletsRouter = Router();
walletsRouter.use(requireAuth);

const walletSchema = z.object({
  chain: z.nativeEnum(Chain),
  address: z.string().trim().min(1).max(128),
  displayName: z.string().trim().min(1).max(80),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  isDefault: z.boolean().optional().default(false),
  /**
   * Y3: "this wallet earns yield". Off unless the user says so — claiming a
   * wallet earns yield is a claim about their finances, and most wallets never
   * earn anything.
   */
  earnsYield: z.boolean().optional(),
});

function validateAddress(chain: Chain, address: string) {
  if (chain === Chain.BASE && !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return "Base addresses must be valid 20-byte hexadecimal addresses.";
  }
  if (chain === Chain.SOLANA && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
    return "Solana addresses must be valid Base58 public keys.";
  }
  return undefined;
}

walletsRouter.get("/", async (req, res) => {
  const wallets = await prisma.walletAccount.findMany({
    where: { ownerClerkId: req.auth!.userId },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
  });
  res.json({ data: wallets });
});

walletsRouter.post("/", async (req, res) => {
  await assertWalletCapacity(req.auth?.userId);
  const input = walletSchema.parse(req.body);
  const address = input.chain === Chain.BASE ? input.address.toLowerCase() : input.address;
  const validationError = validateAddress(input.chain, address);

  if (validationError) {
    res.status(400).json({ error: { code: "INVALID_WALLET_ADDRESS", message: validationError } });
    return;
  }

  const ownerClerkId = req.auth!.userId;
  const wallet = await prisma.$transaction(async (tx) => {
    if (input.isDefault) {
      await tx.walletAccount.updateMany({ where: { ownerClerkId }, data: { isDefault: false } });
    }
    return tx.walletAccount.create({
      data: {
        ownerClerkId,
        chain: input.chain,
        address,
        displayName: input.displayName,
        color: input.color,
        isDefault: input.isDefault,
      },
    });
  });

  res.status(201).json({ data: wallet });
});

walletsRouter.patch("/:id", async (req, res) => {
  const input = walletSchema.partial().parse(req.body);
  const ownerClerkId = req.auth!.userId;
  const existing = await prisma.walletAccount.findFirst({ where: { id: req.params.id, ownerClerkId } });

  if (!existing) {
    res.status(404).json({ error: { code: "WALLET_NOT_FOUND", message: "Wallet was not found." } });
    return;
  }

  const chain = input.chain ?? existing.chain;
  const address = input.address
    ? chain === Chain.BASE
      ? input.address.toLowerCase()
      : input.address
    : existing.address;
  const validationError = validateAddress(chain, address);
  if (validationError) {
    res.status(400).json({ error: { code: "INVALID_WALLET_ADDRESS", message: validationError } });
    return;
  }

  const wallet = await prisma.$transaction(async (tx) => {
    if (input.isDefault) {
      await tx.walletAccount.updateMany({ where: { ownerClerkId }, data: { isDefault: false } });
    }
    return tx.walletAccount.update({
      where: { id: existing.id },
      data: { ...input, chain, address },
    });
  });

  res.json({ data: wallet });
});

walletsRouter.delete("/:id", async (req, res) => {
  const result = await prisma.walletAccount.deleteMany({
    where: { id: req.params.id, ownerClerkId: req.auth!.userId },
  });
  if (result.count === 0) {
    res.status(404).json({ error: { code: "WALLET_NOT_FOUND", message: "Wallet was not found." } });
    return;
  }
  res.status(204).send();
});

/**
 * Syncs one wallet, then runs detection over what it wrote.
 *
 * Per wallet rather than all of them, because the button lives on a wallet row:
 * pressing it should refresh the wallet you are looking at, not spend a
 * provider request on every other address too.
 */
walletsRouter.post("/:id/sync", async (req, res) => {
  const ownerClerkId = req.auth!.userId;
  const wallet = await prisma.walletAccount.findFirst({
    where: { id: req.params.id, ownerClerkId },
    select: { id: true, chain: true, address: true },
  });
  if (!wallet) {
    res.status(404).json({ error: { code: "WALLET_NOT_FOUND", message: "Wallet was not found." } });
    return;
  }
  const result = await syncWalletTransfers(ownerClerkId, wallet);
  const detection = await detectStablecoinEvents(ownerClerkId);
  res.json({ data: { ...result, events: detection.created } });
});

/**
 * Syncs a wallet's stablecoin transfers into the ledger, then runs detection.
 *
 * The summary route above is a live proxy and deliberately stores nothing, so
 * without this there is no path by which an on-chain movement ever reaches the
 * ledger — and detection, which pairs a stablecoin outflow against a naira
 * credit, would have no outflow to pair. Kept separate from the summary route
 * because persisting is a decision, not a side effect of looking.
 */
walletsRouter.post("/sync", async (req, res) => {
  const ownerClerkId = req.auth!.userId;
  const result = await syncWallets(ownerClerkId);
  const detection = await detectStablecoinEvents(ownerClerkId);
  res.json({ data: { ...result, events: detection.created } });
});

walletsRouter.get("/:id/summary", async (req, res) => {
  const wallet = await prisma.walletAccount.findFirst({ where: { id: req.params.id, ownerClerkId: req.auth!.userId } });
  if (!wallet) {
    res.status(404).json({ error: { code: "WALLET_NOT_FOUND", message: "Wallet was not found." } });
    return;
  }
  if (wallet.chain === Chain.BASE && alchemyConfigured("base")) {
    res.json({ data: { chain: wallet.chain, address: wallet.address, provider: "alchemy", transfers: await getBaseWalletTransfers(wallet.address) } });
    return;
  }
  if (wallet.chain === Chain.SOLANA) {
    const { transfers, provider } = await fetchSolanaTransfers(wallet.address, 0);
    res.json({ data: { chain: wallet.chain, address: wallet.address, provider, transfers } });
    return;
  }
  res.json({ data: await getBlockscoutAddressSummary(wallet.chain, wallet.address) });
});
