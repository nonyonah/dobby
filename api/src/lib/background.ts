import { waitUntil } from "@vercel/functions";
import { logger } from "./logger.js";

/**
 * Let a promise finish after the response has been sent.
 *
 * Vercel may freeze a function once its response is complete unless the work
 * is registered with waitUntil. Outside Vercel (local dev, tests) the promise
 * simply runs in the background as before.
 */
export function runAfterResponse(task: Promise<unknown>): void {
  const settled = task.catch((error) => {
    logger.error({ err: error instanceof Error ? error : String(error) }, "background task failed");
  });

  if (process.env.VERCEL === "1") {
    try {
      waitUntil(settled);
      return;
    } catch (error) {
      logger.warn({ err: error instanceof Error ? error : String(error) }, "waitUntil unavailable; running task in background");
    }
  }

  void settled;
}
