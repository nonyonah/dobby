import { logger } from "../lib/logger.js";
import { prisma } from "../lib/prisma.js";

/**
 * Apply the queue migration before the daemon starts claiming rows.
 *
 * Kept idempotent so the checked-in Prisma migration can still be applied
 * normally by `prisma migrate deploy` where database credentials are available.
 */
export async function ensureQueueSchema(): Promise<void> {
  await prisma.$executeRawUnsafe(`ALTER TYPE "ImportStatus" ADD VALUE IF NOT EXISTS 'QUEUED' BEFORE 'PROCESSING'`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "EmailSyncJob" ADD COLUMN IF NOT EXISTS "lookbackDays" INTEGER`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "EmailSyncJob" ADD COLUMN IF NOT EXISTS "limit" INTEGER`);
  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS "TransactionImport_status_createdAt_idx" ON "TransactionImport"("status", "createdAt")`,
  );
  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS "EmailSyncJob_status_createdAt_idx" ON "EmailSyncJob"("status", "createdAt")`,
  );
  logger.info("job queue schema ready");
}
