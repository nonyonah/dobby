import { logger } from "./lib/logger.js";
import { prisma } from "./lib/prisma.js";
import { startScheduler } from "./jobs/scheduler.js";
import { startJobWorker } from "./jobs/queue-worker.js";
import { ensureQueueSchema } from "./jobs/queue-schema.js";

let stopScheduler = () => {};
let stopJobWorker = async () => {};

const ready = ensureQueueSchema()
  .then(() => {
    stopScheduler = startScheduler();
    stopJobWorker = startJobWorker();
  })
  .catch((error: unknown) => {
    logger.error({ err: error instanceof Error ? error.message : String(error) }, "job queue schema setup failed");
    process.exit(1);
  });

const shutdown = async (signal: string) => {
  logger.info({ signal }, "stopping scheduler");
  await ready;
  stopScheduler();
  await stopJobWorker();
  await prisma.$disconnect();
  process.exit(0);
};

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason instanceof Error ? reason : String(reason) }, "unhandled promise rejection");
});
