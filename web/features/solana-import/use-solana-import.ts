"use client";

import { useCallback, useRef, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { DEFAULT_API_ORIGIN } from "@/lib/api-client";
import type { ImportProgress, ImportResult } from "./types";

const API_ORIGIN = (process.env.NEXT_PUBLIC_API_URL || DEFAULT_API_ORIGIN).replace(/\/$/, "");

type PreviewEvent =
  | ({ type: "progress" } & ImportProgress)
  | { type: "result"; data: ImportResult }
  | { type: "error"; error: { code?: string; message: string } };

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    return body.error?.message ?? `The import failed (${response.status}).`;
  } catch {
    return `The import failed (${response.status}).`;
  }
}

/**
 * Streams the import endpoint's newline-delimited JSON.
 *
 * Every price is fetched server-side so neither the CoinGecko nor the Helius
 * key ever reaches the browser. The reader reports each progress event as it
 * arrives, which is what the progress bar counts.
 */
export function useSolanaImport() {
  const { getToken } = useAuth();
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setImporting(false);
  }, []);

  const run = useCallback(
    async (address: string) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setImporting(true);
      setError(null);
      setResult(null);
      setProgress({ stage: "transactions", message: "Starting import", fetched: 0 });

      try {
        const token = await getToken();
        const response = await fetch(`${API_ORIGIN}/v1/solana-import/preview`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/x-ndjson",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ address }),
          signal: controller.signal,
        });

        if (!response.ok) throw new Error(await readError(response));
        if (!response.body) throw new Error("The import stream could not be opened.");

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            if (!line.trim()) continue;
            const event = JSON.parse(line) as PreviewEvent;
            if (event.type === "progress") {
              setProgress({
                stage: event.stage,
                message: event.message,
                done: event.done,
                total: event.total,
                fetched: event.fetched,
              });
            } else if (event.type === "result") {
              setResult(event.data);
            } else if (event.type === "error") {
              throw new Error(event.error.message);
            }
          }
        }
      } catch (caught) {
        if (controller.signal.aborted) return;
        setError(caught instanceof Error ? caught.message : "The import failed.");
      } finally {
        if (!controller.signal.aborted) setImporting(false);
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [getToken],
  );

  /** Re-estimates the Nigeria tax after a user supplies a missing price. */
  const estimateTax = useCallback(
    async (yieldNgn: number): Promise<number | null> => {
      try {
        const token = await getToken();
        const response = await fetch(`${API_ORIGIN}/v1/solana-import/estimate`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ yieldNgn }),
        });
        if (!response.ok) return null;
        const body = (await response.json()) as { data?: { estimatedTaxNgn?: number } };
        return typeof body.data?.estimatedTaxNgn === "number" ? body.data.estimatedTaxNgn : null;
      } catch {
        return null;
      }
    },
    [getToken],
  );

  return { run, cancel, estimateTax, importing, progress, result, error };
}
