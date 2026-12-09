import { prisma } from "../lib/prisma.js";
import { MIN_FIRST_IMPORT_TRANSACTIONS } from "../jobs/first-import-summary.js";

/**
 * Whether this import is the one that should get the month-in-review email.
 *
 * The first successful import of an account is summarised instead of being
 * acknowledged, so exactly one of the two emails goes out for it — sending both
 * would open with a month overview and then immediately follow it with a file
 * receipt for the same event.
 *
 * Anything thin, or already handled, falls back to the ordinary email: hence the
 * transaction floor, and the check that no summary has gone out yet.
 */
export async function claimsFirstImportSummary(ownerClerkId: string, importId: string, rowCount: number): Promise<boolean> {
  if (rowCount < MIN_FIRST_IMPORT_TRANSACTIONS) return false;
  const record = await prisma.transactionImport.findUnique({ where: { id: importId }, select: { createdAt: true } });
  if (!record) return false;
  const [earlier, user] = await Promise.all([
    prisma.transactionImport.count({ where: { ownerClerkId, createdAt: { lt: record.createdAt } } }),
    prisma.user.findUnique({ where: { clerkId: ownerClerkId }, select: { firstImportSummarySentAt: true } }),
  ]);
  return earlier === 0 && user?.firstImportSummarySentAt === null;
}
