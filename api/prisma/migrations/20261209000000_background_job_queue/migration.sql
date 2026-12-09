-- Durable queue for work that can outlive a Vercel Hobby function.
--
-- A request now only enqueues a PDF statement or manual email sync. The daemon
-- claims one row with an atomic update, so a restart cannot run the same job
-- twice.
ALTER TYPE "ImportStatus" ADD VALUE IF NOT EXISTS 'QUEUED' BEFORE 'PROCESSING';

ALTER TABLE "EmailSyncJob" ADD COLUMN IF NOT EXISTS "lookbackDays" INTEGER;
ALTER TABLE "EmailSyncJob" ADD COLUMN IF NOT EXISTS "limit" INTEGER;

CREATE INDEX IF NOT EXISTS "TransactionImport_status_createdAt_idx" ON "TransactionImport"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "EmailSyncJob_status_createdAt_idx" ON "EmailSyncJob"("status", "createdAt");
