"use client";

import { useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { SparklesIcon } from "@hugeicons/core-free-icons";
import { useApi } from "@/hooks/use-api";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { formatCurrency } from "@/lib/format";
import type { SolanaTaxResult } from "./types";

type AnalysisState = "idle" | "loading" | "ready" | "error";

type AnalysisToken = {
  symbol: string;
  received: number;
  sent: number;
  valueNgn: number;
  priced: boolean;
};

function AnalysisStat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="min-w-0">
      <p className="m-0 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">{label}</p>
      <p className="m-0 mt-1 text-[17px] font-semibold tabular-nums tracking-[-0.01em] text-foreground">{value}</p>
      {note ? <p className="m-0 text-[10px] leading-4 text-faint">{note}</p> : null}
    </div>
  );
}

export function WalletTaxAnalysis({ walletId }: { walletId: string }) {
  const api = useApi();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<AnalysisState>("idle");
  const [data, setData] = useState<SolanaTaxResult | null>(null);
  const [analysis, setAnalysis] = useState<string | null>(null);
  const [tokens, setTokens] = useState<AnalysisToken[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setState("loading");
    setError(null);
    setAnalysis(null);
    try {
      const response = await api.get<{ data: SolanaTaxResult }>(`/v1/solana-tax/${walletId}`, { timeoutMs: 90_000 });
      const result = response.data;
      setData(result);

      const byToken = new Map<string, AnalysisToken>();
      for (const record of result.records) {
        const key = record.tokenAddress || record.symbol;
        const current = byToken.get(key) ?? {
          symbol: record.symbol,
          received: 0,
          sent: 0,
          valueNgn: 0,
          priced: false,
        };
        if (record.direction === "out") current.sent += record.amount;
        else current.received += record.amount;
        if (record.valueNgn !== null) {
          current.valueNgn += record.valueNgn;
          current.priced = true;
        }
        byToken.set(key, current);
      }
      const tokenRows = [...byToken.values()].sort((left, right) => right.valueNgn - left.valueNgn);
      setTokens(tokenRows);

      const reply = await api.post<{ data: { analysis: string } }>(
        "/v1/solana-tax/analysis",
        {
          ...result.summary,
          taxYearLabel: result.tax.taxYearLabel,
          tokens: tokenRows,
        },
        { timeoutMs: 90_000 },
      );
      setAnalysis(reply.data.analysis);
      setState("ready");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not analyze this wallet.");
      setState("error");
    }
  };

  const openModal = () => {
    setOpen(true);
    if (state === "idle" || state === "error") void load();
  };

  const summary = data?.summary;

  return (
    <>
      <Card size="sm" className="relative overflow-hidden border border-line/70 bg-card">
        <span aria-hidden="true" className="absolute inset-y-4 start-0 w-0.5 rounded-full bg-brand/70" />
        <div className="flex flex-wrap items-center justify-between gap-3 ps-3">
          <div className="flex min-w-0 items-start gap-3">
            <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand-600">
              <HugeiconsIcon icon={SparklesIcon} size={17} strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <p className="m-0 text-[13px] font-semibold text-foreground">AI wallet analysis</p>
                <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                  12 months
                </span>
              </div>
              <p className="m-0 mt-1 max-w-md text-[11px] leading-5 text-muted-foreground">
                Money in and out, yield, your tax estimate, and every token this wallet touched.
              </p>
            </div>
          </div>
          <Button size="small" variant="primary" onClick={openModal} className="max-sm:w-full">
            Analyze wallet
          </Button>
        </div>
      </Card>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Solana wallet analysis</DialogTitle>
            <DialogDescription>
              Last 12 months · Data by CoinGecko · Advisory estimate, not a filing.
            </DialogDescription>
          </DialogHeader>

          <DialogPanel className="max-h-[64vh]">
            {state === "loading" ? (
              <div className="min-h-[280px] space-y-4">
                <p className="m-0 text-[12px] text-muted-foreground">Pricing the last 12 months of activity. This can take up to a minute.</p>
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                  {[0, 1, 2, 3].map((item) => (
                    <div key={item} className="space-y-2">
                      <Skeleton className="h-2.5 w-14" />
                      <Skeleton className="h-5 w-20" />
                    </div>
                  ))}
                </div>
                <div className="space-y-2">
                  <Skeleton className="h-3 w-full" />
                  <Skeleton className="h-3 w-11/12" />
                  <Skeleton className="h-3 w-4/5" />
                </div>
              </div>
            ) : null}

            {state === "error" ? (
              <div className="space-y-3">
                <p className="m-0 text-[13px] font-medium text-foreground">Analysis unavailable</p>
                <p className="m-0 text-[12px] leading-5 text-muted-foreground">{error}</p>
                <Button size="small" variant="secondary" onClick={() => void load()}>
                  Try again
                </Button>
              </div>
            ) : null}

            {state === "ready" && summary ? (
              <div className="space-y-5">
                <div className="grid grid-cols-2 gap-2 rounded-xl border border-line bg-secondary/30 p-3 sm:grid-cols-4">
                  <AnalysisStat label="Total in" value={formatCurrency(summary.totalInNgn, "NGN")} />
                  <AnalysisStat label="Total out" value={formatCurrency(summary.totalOutNgn, "NGN")} />
                  <AnalysisStat label="Yield" value={formatCurrency(summary.yieldNgn, "NGN")} note="Investment income" />
                  <AnalysisStat label="Estimated tax" value={formatCurrency(summary.estimatedTaxNgn, "NGN")} note="Nigeria" />
                </div>

                {tokens.length > 0 ? (
                  <div className="border-t border-line pt-4">
                    <p className="m-0 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">
                      Tokens {tokens.length}
                    </p>
                    <ul className="m-0 mt-2 grid max-h-56 list-none grid-cols-1 gap-2 overflow-y-auto p-0 pe-1 sm:grid-cols-2">
                      {tokens.map((token, index) => (
                        <li
                          key={`${token.symbol}-${index}`}
                          className="flex items-center justify-between gap-2 rounded-lg border border-line px-2.5 py-2"
                        >
                          <span className="min-w-0">
                            <span className="block truncate text-[12px] font-medium text-foreground">{token.symbol}</span>
                            <span className="block truncate text-[10px] text-faint">
                              {token.received > 0 ? `in ${token.received.toLocaleString("en-US", { maximumFractionDigits: 4 })}` : null}
                              {token.received > 0 && token.sent > 0 ? " · " : null}
                              {token.sent > 0 ? `out ${token.sent.toLocaleString("en-US", { maximumFractionDigits: 4 })}` : null}
                            </span>
                          </span>
                          <span className="shrink-0 text-right text-[11px] tabular-nums text-muted-foreground">
                            {token.priced ? formatCurrency(token.valueNgn, "NGN") : "No quote"}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {analysis ? (
                  <div className="rounded-xl border border-line bg-secondary/35 p-4">
                    <p className="m-0 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">AI read</p>
                    <div className="mt-2 whitespace-pre-wrap text-[13px] leading-6 text-foreground">{analysis}</div>
                  </div>
                ) : null}

                {summary.unavailableCount > 0 ? (
                  <p className="m-0 text-[11px] leading-5 text-muted-foreground">
                    {summary.unavailableCount} movement{summary.unavailableCount === 1 ? "" : "s"} had no CoinGecko quote last
                    12 months and {summary.unavailableCount === 1 ? "is" : "are"} not included in these totals.
                  </p>
                ) : null}
              </div>
            ) : null}
          </DialogPanel>

          <DialogFooter variant="bare" className="justify-between">
            <span className="text-[10px] text-faint">Data by Coingecko API</span>
            <span className="text-[10px] text-faint">{data?.tax.taxYearLabel}</span>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
