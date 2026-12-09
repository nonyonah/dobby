import { ImportStatus } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { notifyImportComplete } from "../lib/mailer.js";
import { processPdfStatement } from "./pipeline.js";
import { claimsFirstImportSummary } from "./first-import.js";

/** Run one claimed PDF statement import and settle its terminal state. */
export async function runPdfImportJob(importId: string): Promise<void> {
  const record = await prisma.transactionImport.findUnique({
    where: { id: importId },
    select: { id: true, ownerClerkId: true, objectKey: true, originalName: true },
  });
  if (!record?.objectKey) {
    await prisma.transactionImport.update({
      where: { id: importId },
      data: { status: ImportStatus.FAILED, errorMessage: "Import has no stored file." },
    });
    return;
  }

  const filename = record.originalName ?? "import";
  try {
    await processPdfStatement(record.ownerClerkId, { id: record.id, objectKey: record.objectKey });
    const [saved, reviewCount] = await Promise.all([
      prisma.transactionImport.findUnique({ where: { id: record.id }, select: { rowCount: true } }),
      prisma.transactionReviewItem.count({ where: { importId: record.id, ownerClerkId: record.ownerClerkId } }),
    ]);
    const rowCount = saved?.rowCount ?? reviewCount;
    if (await claimsFirstImportSummary(record.ownerClerkId, record.id, rowCount)) return;
    await notifyImportComplete(record.ownerClerkId, { filename, rowCount, reviewCount });
  } catch (error) {
    const message = error instanceof Error ? error.message : "PDF statement processing failed.";
    logger.error({ importId: record.id, error: message }, "PDF bank statement job failed");
    await prisma.transactionImport.update({
      where: { id: record.id },
      data: { status: ImportStatus.FAILED, errorMessage: message },
    });
    await notifyImportComplete(record.ownerClerkId, { filename, rowCount: 0, reviewCount: 0, failed: message });
  }
}
