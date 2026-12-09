import { logger } from "./lib/logger.js";
import { prisma } from "./lib/prisma.js";
import { startScheduler } from "./jobs/scheduler.js";

const stopScheduler = startScheduler();

const shutdown = async (signal: string) => {
  logger.info({ signal }, "stopping scheduler");
  stopScheduler();
  await prisma.$disconnect();
  process.exit(0);
};

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason instanceof Error ? reason : String(reason) }, "unhandled promise rejection");
});
