import { ImportStatus } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { runEmailSync, syncColumns } from "../emails/sync.js";
import { notifyEmailSyncComplete } from "../lib/mailer.js";
import type { EmailProvider } from "../emails/providers.js";
import { runPdfImportJob } from "../imports/pdf-job.js";

const POLL_MS = 3_000;
const STALE_PROCESSING_MS = 30 * 60_000;

async function claimPdfImport(): Promise<string | null> {
  const candidate = await prisma.transactionImport.findFirst({
    where: { status: ImportStatus.QUEUED },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });
  if (!candidate) return null;
  const claimed = await prisma.transactionImport.updateMany({
    where: { id: candidate.id, status: ImportStatus.QUEUED },
    data: { status: ImportStatus.PROCESSING, errorMessage: null },
  });
  return claimed.count === 1 ? candidate.id : null;
}

async function claimEmailSync() {
  const candidate = await prisma.emailSyncJob.findFirst({
    where: { status: "queued" },
    orderBy: { createdAt: "asc" },
  });
  if (!candidate) return null;
  const claimed = await prisma.emailSyncJob.updateMany({
    where: { id: candidate.id, status: "queued" },
    data: { status: "processing", errorMessage: null },
  });
  return claimed.count === 1 ? candidate : null;
}

async function runEmailJob(job: Awaited<ReturnType<typeof claimEmailSync>>): Promise<void> {
  if (!job) return;
  try {
    const counts = await runEmailSync(job.ownerClerkId, job.provider as EmailProvider, job.id, {
      lookbackDays: job.lookbackDays ?? undefined,
      limit: job.limit ?? undefined,
    });
    await prisma.emailSyncJob.update({
      where: { id: job.id },
      data: { ...syncColumns(counts), status: "completed" },
    });
    logger.info({ jobId: job.id, provider: job.provider, ...counts }, "queued email sync completed");
    await notifyEmailSyncComplete(job.ownerClerkId, job.provider as EmailProvider, counts);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ jobId: job.id, provider: job.provider, error: message }, "queued email sync failed");
    await prisma.emailSyncJob
      .update({ where: { id: job.id }, data: { status: "failed", errorMessage: message.slice(0, 500) } })
      .catch(() => undefined);
  }
}

async function runOne(importFirst: boolean): Promise<boolean> {
  if (importFirst) {
    const importId = await claimPdfImport();
    if (importId) {
      await runPdfImportJob(importId);
      return true;
    }
    const emailJob = await claimEmailSync();
    if (emailJob) {
      await runEmailJob(emailJob);
      return true;
    }
  } else {
    const emailJob = await claimEmailSync();
    if (emailJob) {
      await runEmailJob(emailJob);
      return true;
    }
    const importId = await claimPdfImport();
    if (importId) {
      await runPdfImportJob(importId);
      return true;
    }
  }
  return false;
}

/**
 * Durable queue for work that can outlive a Vercel function.
 *
 * The API only enqueues; the daemon claims one row at a time with an atomic
 * status update, so a restarted or duplicated worker can never run the same
 * import twice.
 */
export function startJobWorker() {
  let stopped = false;
  let importFirst = true;

  const loop = (async () => {
    const interrupted = await prisma.transactionImport
      .updateMany({
        where: { status: ImportStatus.PROCESSING, updatedAt: { lt: new Date(Date.now() - STALE_PROCESSING_MS) } },
        data: { status: ImportStatus.FAILED, errorMessage: "Processing was interrupted — please try again." },
      })
      .catch((error: unknown) => {
        logger.warn({ err: error instanceof Error ? error.message : String(error) }, "import queue recovery failed");
        return { count: 0 };
      });
    if (interrupted.count > 0) logger.info({ interrupted: interrupted.count }, "marked stale imports as failed");

    while (!stopped) {
      try {
        const worked = await runOne(importFirst);
        importFirst = !importFirst;
        if (!worked) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      } catch (error) {
        logger.error({ err: error instanceof Error ? error.message : String(error) }, "job worker loop failed");
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
    }
  })();

  return async () => {
    stopped = true;
    await loop;
  };
}
