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
import type { HistoryCoverage, SolanaTaxResult } from "./types";

type AnalysisState = "idle" | "loading" | "ready" | "error";

type AnalysisToken = {
  symbol: string;
  received: number;
  sent: number;
  valueNgn: number;
  priced: boolean;
};

type AnalysisSummary = SolanaTaxResult["summary"];

/**
 * The analysis endpoint caps the token list it accepts. Sending more would turn
 * a readable analysis into a validation error on exactly the wallets that need
 * this most — the ones holding dozens of long-tail tokens.
 */
const ANALYSIS_TOKEN_LIMIT = 80;
/** Tokens past this many are not staggered; the wait stops being worth it. */
const STAGGER_LIMIT = 10;

const amount = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 4 });

function shortDate(value: string): string {
  return new Date(value).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** One labelled figure. `emphasis` is the two money totals, which carry the answer. */
function Figure({
  label,
  value,
  note,
  emphasis = false,
  delay = 0,
}: {
  label: string;
  value: string;
  note?: string;
  emphasis?: boolean;
  delay?: number;
}) {
  return (
    <div className="animate-fade-up min-w-0" style={{ animationDelay: `${delay}ms` }}>
      <p className="m-0 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">{label}</p>
      <p
        className={
          emphasis
            ? "mono m-0 mt-1.5 text-[24px] font-semibold leading-none tracking-[-0.02em] tabular-nums text-foreground"
            : "mono m-0 mt-1 text-[15px] font-semibold leading-none tracking-[-0.01em] tabular-nums text-foreground"
        }
      >
        {value}
      </p>
      {note ? <p className="m-0 mt-1 text-[10px] leading-4 text-faint">{note}</p> : null}
    </div>
  );
}

/**
 * Why the figures cover less than the advertised year.
 *
 * A zero that means "we could not see" and a zero that means "there was
 * nothing" look identical on screen, and this is a tax panel — saying which one
 * it is matters more than the layout.
 */
function coverageNote(coverage: HistoryCoverage | undefined): string | null {
  if (!coverage) return null;
  if (!coverage.fullHistory) {
    const reach = coverage.oldestAt ? ` This read only reaches back to ${shortDate(coverage.oldestAt)}.` : "";
    return `Read from the public Solana network, which serves recent history rather than a full year.${reach} Older movements are not in these totals.`;
  }
  if (coverage.truncated) {
    return "This read stopped before the start of the window, so older movements are missing from these totals.";
  }
  return null;
}

/**
 * The priced result, with no fetching inside it.
 *
 * Split out so the panel can be rendered against known figures — the design of
 * a zero, a partial read and a full year is the part worth checking, and none
 * of them should require a live wallet to look at.
 */
export function AnalysisResultView({
  summary,
  coverage,
  movements,
  tokens,
  analysis,
}: {
  summary: AnalysisSummary;
  coverage?: HistoryCoverage;
  movements: { in: number; out: number };
  tokens: AnalysisToken[];
  analysis: string | null;
}) {
  const partialNote = coverageNote(coverage);
  const nothingFound = summary.transactionCount === 0;
  const taxable = summary.yieldNgn > 0 || summary.estimatedTaxNgn > 0;

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-4">
        <Figure
          label="Money in"
          value={formatCurrency(summary.totalInNgn, "NGN")}
          emphasis
          note={
            movements.in === 0 ? "No incoming transfers" : summary.totalInNgn === 0 ? "No CoinGecko quote" : undefined
          }
        />
        <Figure
          label="Money out"
          value={formatCurrency(summary.totalOutNgn, "NGN")}
          emphasis
          note={
            movements.out === 0 ? "No outgoing transfers" : summary.totalOutNgn === 0 ? "No CoinGecko quote" : undefined
          }
          delay={40}
        />
      </div>

      <div className="grid grid-cols-2 gap-4 border-t border-line pt-4">
        <Figure label="Yield" value={formatCurrency(summary.yieldNgn, "NGN")} note="Investment income" delay={80} />
        <Figure
          label="Estimated tax"
          value={formatCurrency(summary.estimatedTaxNgn, "NGN")}
          note={taxable ? "Nigeria · advisory" : "No taxable income found"}
          delay={120}
        />
      </div>

      {nothingFound ? (
        <p className="m-0 rounded-xl border border-line bg-secondary/35 px-3 py-2.5 text-[11px] leading-5 text-muted-foreground">
          No transfers were found for this wallet in the window read, so there is nothing to price yet.
          {partialNote ? " The note below explains how far back this wallet was read." : null}
        </p>
      ) : null}

      {tokens.length > 0 ? (
        <div className="border-t border-line pt-4">
          <p className="m-0 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">Tokens · {tokens.length}</p>
          <ul className="m-0 mt-2 grid max-h-56 list-none grid-cols-1 gap-1 overflow-y-auto p-0 pe-1 sm:grid-cols-2">
            {tokens.map((token, index) => (
              <li
                key={`${token.symbol}-${index}`}
                className="animate-fade-up flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 transition-colors duration-150 ease-[var(--ease-out)] hover:bg-secondary/60"
                style={{ animationDelay: `${Math.min(index, STAGGER_LIMIT) * 30}ms` }}
              >
                <span className="min-w-0">
                  <span className="block truncate text-[12px] font-medium text-foreground">{token.symbol}</span>
                  <span className="block truncate text-[10px] tabular-nums text-faint">
                    {token.received > 0 ? `in ${amount(token.received)}` : null}
                    {token.received > 0 && token.sent > 0 ? " · " : null}
                    {token.sent > 0 ? `out ${amount(token.sent)}` : null}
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
        <div className="border-t border-line pt-4">
          <p className="m-0 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">AI read</p>
          <div className="mt-2 whitespace-pre-wrap text-[13px] leading-6 text-foreground">{analysis}</div>
        </div>
      ) : null}

      {summary.unavailableCount > 0 ? (
        <p className="m-0 text-[11px] leading-5 text-muted-foreground">
          {summary.unavailableCount} movement{summary.unavailableCount === 1 ? "" : "s"} had no CoinGecko quote and{" "}
          {summary.unavailableCount === 1 ? "is" : "are"} not included in these totals.
        </p>
      ) : null}

      {partialNote ? <p className="m-0 text-[11px] leading-5 text-faint">{partialNote}</p> : null}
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
  // Counted separately from the naira totals: a movement with no CoinGecko
  // quote still happened, and saying "No incoming transfers" about it would be
  // wrong in the one place a user is reading their numbers closely.
  const [movements, setMovements] = useState({ in: 0, out: 0 });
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
      setMovements({
        in: result.records.filter((record) => record.direction !== "out").length,
        out: result.records.filter((record) => record.direction === "out").length,
      });

      const reply = await api.post<{ data: { analysis: string } }>(
        "/v1/solana-tax/analysis",
        {
          ...result.summary,
          taxYearLabel: result.tax.taxYearLabel,
          coverage: result.coverage,
          tokens: tokenRows.slice(0, ANALYSIS_TOKEN_LIMIT),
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
      <Card size="sm" className="border border-line/70 bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3">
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
            <DialogTitle>Wallet analysis</DialogTitle>
            <DialogDescription>
              {state === "ready" && data
                ? `${summary?.transactionCount.toLocaleString("en-US") ?? 0} transfers · ${data.tax.taxYearLabel}`
                : "Priced with CoinGecko · Advisory estimate, not a filing."}
            </DialogDescription>
          </DialogHeader>

          <DialogPanel className="max-h-[64vh]">
            {state === "loading" ? (
              <div className="min-h-[280px] space-y-5">
                <p className="m-0 text-[12px] leading-5 text-muted-foreground">
                  Reading on-chain history and pricing every movement. This can take up to a minute.
                </p>
                <div className="grid grid-cols-2 gap-4">
                  {[0, 1].map((item) => (
                    <div key={item} className="space-y-2.5">
                      <Skeleton className="h-2.5 w-16" />
                      <Skeleton className="h-6 w-28" />
                    </div>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-4 border-t border-line pt-4">
                  {[0, 1].map((item) => (
                    <div key={item} className="space-y-2">
                      <Skeleton className="h-2.5 w-12" />
                      <Skeleton className="h-4 w-20" />
                    </div>
                  ))}
                </div>
                <div className="space-y-2 border-t border-line pt-4">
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
              <AnalysisResultView
                summary={summary}
                coverage={data?.coverage}
                movements={movements}
                tokens={tokens}
                analysis={analysis}
              />
            ) : null}
          </DialogPanel>

          <DialogFooter variant="bare" className="justify-between">
            <span className="text-[10px] text-faint">Data by CoinGecko</span>
            <span className="text-[10px] text-faint">{data?.tax.taxYearLabel}</span>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
