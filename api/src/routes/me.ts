import { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireAuth } from "../middleware/auth.js";
import { TRIAL_DAYS, entitlementSelect, getAccess } from "../lib/entitlement.js";
import { taxCountryForJurisdiction } from "../tax/registry.js";
import { DEFAULT_CATEGORIES, LEGACY_CATEGORY_RENAMES } from "../lib/default-categories.js";
import { logger } from "../lib/logger.js";
import { runAfterResponse } from "../lib/background.js";
import { sendWelcome } from "../lib/mailer.js";

export const meRouter = Router();

const profileUpdateSchema = z.object({
  currency: z.string().trim().length(3).toUpperCase().optional(),
  country: z.string().trim().min(2).max(2).toUpperCase().nullable().optional(),
  taxJurisdiction: z.string().trim().max(64).nullable().optional(),
  theme: z.enum(["light", "dark", "system"]).nullable().optional(),
  accentColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
  firstName: z.string().trim().min(1).max(80).optional(),
  lastName: z.string().trim().max(80).optional(),
  onboarded: z.literal(true).optional(),
});

meRouter.use(requireAuth);

meRouter.get("/", async (req, res) => {
  const clerkId = req.auth!.userId;
  const [user, categoryCount] = await Promise.all([
    prisma.user.upsert({
      where: { clerkId },
      create: {
        clerkId,
        profile: { create: {} },
      },
      update: {},
      include: { profile: true },
    }),
    prisma.category.count({ where: { ownerClerkId: clerkId } }),
  ]);
  if (categoryCount === 0) {
    // Seeded from the shared list rather than inline, because the deterministic
    // statement patterns and the tax table both name these categories. An inline
    // copy drifted from them: "Phone & Data" and "Cash withdrawal" were being
    // matched by patterns against a set the user did not have, so every one of
    // those rows fell through to Uncategorized.
    await prisma.category.createMany({
      data: DEFAULT_CATEGORIES.map((name) => ({ ownerClerkId: clerkId, name })),
      skipDuplicates: true,
    });
  }

  // Existing accounts are brought forward rather than abandoned: the old generic
  // names are renamed in place so their history follows, and any default the
  // account is missing is added alongside. Without this, a user created before
  // the statement patterns existed has no "Phone & Data" to match into, and
  // every one of those rows lands in Uncategorized.
  //
  // "Income" is deliberately not renamed. It became three distinct categories,
  // and guessing where a user's old income rows belong would move real money
  // between reports.
  if (categoryCount > 0) {
    const existing = await prisma.category.findMany({ where: { ownerClerkId: clerkId }, select: { id: true, name: true } });
    const byName = new Map(existing.map((category) => [category.name.trim().toLowerCase(), category.id]));
    const operations = Object.entries(LEGACY_CATEGORY_RENAMES)
      .filter(([from, to]) => byName.has(from) && !byName.has(to))
      .map(([from, to]) => prisma.category.update({ where: { id: byName.get(from)! }, data: { name: to } }));
    const missing = DEFAULT_CATEGORIES.filter((name) => !byName.has(name.toLowerCase()));
    if (missing.length > 0) {
      operations.push(...missing.map((name) => prisma.category.create({ data: { ownerClerkId: clerkId, name } })));
    }
    if (operations.length > 0) await prisma.$transaction(operations);
  }

  // Entitlement is computed, never written back. Persisting the answer here
  // meant a read could downgrade an account — and it had no reason to, since
  // `getAccess` already accounts for the passage of time on every call.
  const entitlement = getAccess(
    await prisma.user.findUnique({ where: { clerkId }, select: entitlementSelect }),
  );

  res.json({
    data: {
      ...user,
      entitlement,
      // Kept for older clients; new ones read `entitlement` directly.
      plan: entitlement.isPro ? (entitlement.status === "trial" ? "TRIAL" : "ACTIVE") : "EXPIRED",
      trialEndsAt: entitlement.trialEndsAt,
      trialDaysLeft: entitlement.trialDaysLeft,
      trialDays: TRIAL_DAYS,
    },
  });
});

meRouter.patch("/", async (req, res) => {
  const clerkId = req.auth!.userId;
  const input = profileUpdateSchema.parse(req.body);

  // Nested under `user.upsert`, so the relation scalar (clerkId) is set by
  // Prisma from the parent — passing it explicitly fails validation.
  const profileCreate: Prisma.ProfileCreateWithoutUserInput = {};
  const profileUpdate: Prisma.ProfileUpdateWithoutUserInput = {};
  if (input.currency !== undefined) { profileCreate.currency = input.currency; profileUpdate.currency = input.currency; }
  if (input.country !== undefined) { profileCreate.country = input.country; profileUpdate.country = input.country; }
  if (input.taxJurisdiction !== undefined) { profileCreate.taxJurisdiction = input.taxJurisdiction; profileUpdate.taxJurisdiction = input.taxJurisdiction; }
  if (input.theme !== undefined) { profileCreate.theme = input.theme; profileUpdate.theme = input.theme; }
  if (input.accentColor !== undefined) { profileCreate.accentColor = input.accentColor; profileUpdate.accentColor = input.accentColor; }

  const userCreate: Prisma.UserUncheckedCreateInput = { clerkId };
  const userUpdate: Prisma.UserUncheckedUpdateInput = {};
  if (input.firstName !== undefined) { userCreate.firstName = input.firstName; userUpdate.firstName = input.firstName; }
  if (input.lastName !== undefined) { userCreate.lastName = input.lastName; userUpdate.lastName = input.lastName; }
  // The transition, not the flag. `onboarded: true` is posted by the onboarding
  // flow *and* by the "Get started" dismiss, so firing on the flag alone would
  // send a welcome email to somebody who had already got one the moment they
  // closed a menu. Only an account that was not onboarded before can be
  // completing onboarding.
  const wasOnboarded = await prisma.user.findUnique({ where: { clerkId }, select: { onboardedAt: true } });
  const finishingOnboarding = input.onboarded === true && !wasOnboarded?.onboardedAt;
  if (input.onboarded) { userCreate.onboardedAt = new Date(); userUpdate.onboardedAt = new Date(); }

  const user = await prisma.user.upsert({
    where: { clerkId },
    create: {
      ...userCreate,
      profile: { create: profileCreate },
    },
    update: {
      ...userUpdate,
      profile: { upsert: { create: profileCreate, update: profileUpdate } },
    },
    include: { profile: true },
  });

  if (finishingOnboarding && userUpdate.onboardedAt) {
    // Best-effort, and only after the row is written: a welcome email that
    // arrives before the account exists would greet somebody with a dead link.
    runAfterResponse(
      sendWelcome(clerkId, {
        importedCount: await countTransactions(clerkId),
        categoriesFound: [],
        nextPath: "/insights",
      }).catch((error: unknown) => {
        logger.warn({ clerkId, err: error }, "welcome email failed");
      }),
    );
  }

  // Keep the tax engine in step with the jurisdiction chosen in Settings. The
  // tax module reads its own TaxProfile.country to pick the tax currency, so
  // without this a user in Nigeria whose profile says "nigeria" would still be
  // estimated in USD on the dashboard.
  if (input.taxJurisdiction !== undefined) {
    const taxCountry = taxCountryForJurisdiction(input.taxJurisdiction);
    const currentYear = new Date().getUTCFullYear();
    await prisma.taxProfile.upsert({
      where: { ownerClerkId: clerkId },
      create: { ownerClerkId: clerkId, country: taxCountry, taxYear: currentYear },
      update: { country: taxCountry },
    });
  }

  res.json({ data: user });
});

/** How much the new account has to look at, so the welcome email is not empty. */
async function countTransactions(clerkId: string): Promise<number> {
  try {
    return await prisma.transaction.count({ where: { ownerClerkId: clerkId } });
  } catch {
    return 0;
  }
}
