"use client";

import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowDownLeft, ArrowUpRight, Coins, Loader2, Receipt, Sparkles, Wallet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { formatCurrency } from "@/lib/format";
import { useSolanaImport } from "./use-solana-import";
import type { ImportSummary, WalletRecord } from "./types";

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ATTRIBUTION = "Data by Coingecko API";

const TYPE_LABEL: Record<WalletRecord["type"], string> = {
  received: "Received",
  sent: "Sent",
  swap: "Swap",
  yield: "Yield",
};

function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-6)}`;
}

function shortDate(value: string): string {
  return new Date(value).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

function amountLabel(amount: number, symbol: string): string {
  const formatted = amount >= 1 ? amount.toLocaleString("en-US", { maximumFractionDigits: 4 }) : amount.toPrecision(4);
  return `${formatted} ${symbol}`;
}

function SummaryCard({ label, value, note, icon }: { label: string; value: string; note?: string; icon: React.ReactNode }) {
  return (
    <Card size="sm" className="border border-line/70 bg-card">
      <CardContent className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <p className="m-0 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">{label}</p>
          <span className="text-muted-foreground">{icon}</span>
        </div>
        <p className="m-0 text-[20px] font-semibold tabular-nums tracking-[-0.02em] text-foreground">{value}</p>
        {note ? <p className="m-0 text-[11px] leading-4 text-faint">{note}</p> : null}
      </CardContent>
    </Card>
  );
}

function ProgressPanel({ message, done, total, fetched }: { message: string; done?: number; total?: number; fetched?: number }) {
  const percent = total && total > 0 ? Math.min(100, Math.round(((done ?? 0) / total) * 100)) : undefined;
  return (
    <Card size="sm" className="border border-line/70 bg-card">
      <CardContent className="flex flex-col gap-3">
        <div className="flex items-center gap-2 text-[13px] font-medium text-foreground">
          <Loader2 className="size-4 animate-spin text-primary" aria-hidden="true" />
          <span>{message}</span>
        </div>
        <Progress value={percent ?? 100} className={percent === undefined ? "animate-pulse" : undefined} />
        <p className="m-0 text-[12px] text-muted-foreground">
          {typeof fetched === "number" ? `${fetched} transactions read · ` : ""}
          {percent !== undefined ? `${percent}% of movements priced` : "Fetching the last 12 months, newest first"}
        </p>
      </CardContent>
    </Card>
  );
}

export function SolanaImportPage() {
  const { run, cancel, estimateTax, importing, progress, result, error } = useSolanaImport();
  const [address, setAddress] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [overrides, setOverrides] = useState<Record<string, number>>({});
  const [manualInputs, setManualInputs] = useState<Record<string, string>>({});
  const [taxEstimate, setTaxEstimate] = useState<number | null>(null);
  const [applyingPrice, setApplyingPrice] = useState<string | null>(null);

  useEffect(() => {
    setOverrides({});
    setManualInputs({});
    setTaxEstimate(null);
  }, [result]);

  const rows = useMemo(() => {
    if (!result) return [];
    const rate = result.ngnPerUsd ?? 0;
    return result.records.map((record) => {
      const override = overrides[record.id];
      if (override === undefined || rate <= 0) return record;
      return {
        ...record,
        priceUsd: override,
        priceNgn: override * rate,
        valueUsd: record.amount * override,
        valueNgn: record.amount * override * rate,
        priceAvailable: true,
      };
    });
  }, [result, overrides]);

  const summary: ImportSummary | null = useMemo(() => {
    if (!result) return null;
    if (Object.keys(overrides).length === 0) {
      return { ...result.summary, estimatedTaxNgn: taxEstimate ?? result.summary.estimatedTaxNgn };
    }
    const next = { ...result.summary };
    next.totalInNgn = 0;
    next.totalOutNgn = 0;
    next.yieldNgn = 0;
    next.conversionsNgn = 0;
    for (const row of rows) {
      if (!row.priceAvailable || row.valueNgn === null) continue;
      if (row.direction === "out") {
        next.totalOutNgn += row.valueNgn;
        if (row.type === "swap") next.conversionsNgn += row.valueNgn;
      } else {
        next.totalInNgn += row.valueNgn;
        if (row.type === "yield") next.yieldNgn += row.valueNgn;
      }
    }
    next.pricedCount = rows.filter((row) => row.priceAvailable).length;
    next.unavailableCount = rows.filter((row) => !row.priceAvailable).length;
    next.stampDutyNgn = next.conversionsNgn * 0.015;
    next.estimatedTaxNgn = taxEstimate ?? result.summary.estimatedTaxNgn;
    return next;
  }, [result, rows, overrides, taxEstimate]);

  const submit = () => {
    const value = address.trim();
    if (!ADDRESS.test(value)) {
      setInputError("Enter a valid Solana wallet address (32–44 base58 characters).");
      return;
    }
    setInputError(null);
    void run(value);
  };

  const applyManualPrice = async (record: WalletRecord) => {
    const entered = Number(manualInputs[record.id]);
    if (!Number.isFinite(entered) || entered <= 0) return;
    const nextOverrides = { ...overrides, [record.id]: entered };
    setOverrides(nextOverrides);
    if (record.type !== "yield" || !result) return;

    const rate = result.ngnPerUsd ?? 0;
    if (rate <= 0) return;
    const totalYield = result.records.reduce((sum, row) => {
      const override = nextOverrides[row.id];
      if (row.type !== "yield") return sum;
      if (override !== undefined) return sum + row.amount * override * rate;
      return row.priceAvailable ? sum + (row.valueNgn ?? 0) : sum;
    }, 0);
    setApplyingPrice(record.id);
    const estimate = await estimateTax(totalYield);
    if (estimate !== null) setTaxEstimate(estimate);
    setApplyingPrice(null);
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 px-4 py-6 sm:px-6 sm:py-8">
        <header className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/25 bg-primary/10 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-primary">
              <Sparkles className="size-3" aria-hidden="true" />
              New for Long Tail
            </span>
            <span className="text-[11px] font-medium text-faint">{ATTRIBUTION}</span>
          </div>
          <div>
            <h1 className="m-0 text-[26px] font-semibold tracking-[-0.02em] text-foreground sm:text-[32px]">Solana wallet import</h1>
            <p className="m-0 mt-1.5 max-w-2xl text-pretty text-[13px] leading-relaxed text-muted-foreground sm:text-[14px]">
              Paste a Solana address to read the last 12 months of transactions and price every token at the time it moved.
              Read-only — Dobby never asks you to connect a wallet or sign anything.
            </p>
          </div>
        </header>

        <Card size="sm" className="border border-line/70 bg-card">
          <CardContent className="flex flex-col gap-3">
            <label htmlFor="solana-address" className="text-[12px] font-medium text-foreground">
              Wallet address
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                id="solana-address"
                value={address}
                onChange={(event) => {
                  setAddress(event.target.value);
                  if (inputError) setInputError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") submit();
                }}
                placeholder="e.g. 6QJW…h3Tn"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={Boolean(inputError)}
                className="h-10 font-mono text-[12px] sm:flex-1"
                disabled={importing}
              />
              {importing ? (
                <Button variant="outline" size="default" className="h-10 px-4" onClick={cancel}>
                  Cancel
                </Button>
              ) : (
                <Button variant="primary" size="default" className="h-10 px-5" onClick={submit}>
                  Import
                </Button>
              )}
            </div>
            {inputError ? <p className="m-0 text-[12px] text-destructive">{inputError}</p> : null}
            <p className="m-0 text-[11px] leading-4 text-faint">
              Only a public address is needed. Dobby reads history through Helius and prices it with CoinGecko.
            </p>
          </CardContent>
        </Card>

        {error ? (
          <div className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-3">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
            <div>
              <p className="m-0 text-[13px] font-medium text-foreground">Import failed</p>
              <p className="m-0 mt-0.5 text-[12px] leading-5 text-muted-foreground">{error}</p>
            </div>
          </div>
        ) : null}

        {importing && progress ? (
          <ProgressPanel message={progress.message} done={progress.done} total={progress.total} fetched={progress.fetched} />
        ) : null}

        {result && summary ? (
          <>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <p className="m-0 text-[13px] font-medium text-foreground">
                  {shortAddress(result.address)}
                  <span className="ml-2 font-normal text-muted-foreground">
                    {shortDate(result.windowStart)} – {shortDate(result.windowEnd)}
                  </span>
                </p>
                <p className="m-0 mt-0.5 text-[11px] text-faint">
                  {summary.transactionCount} movements · {summary.pricedCount} priced · {summary.unavailableCount} awaiting a price
                  {result.provider ? ` · history via ${result.provider === "public-rpc" ? "public RPC" : result.provider}` : ""}
                  {result.truncated ? " · recent history only" : ""}
                </p>
              </div>
              <p className="m-0 text-[11px] font-medium text-faint">{ATTRIBUTION}</p>
            </div>

            <div className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
              <SummaryCard label="Total in" value={formatCurrency(summary.totalInNgn, "NGN")} icon={<ArrowDownLeft className="size-4" />} />
              <SummaryCard label="Total out" value={formatCurrency(summary.totalOutNgn, "NGN")} icon={<ArrowUpRight className="size-4" />} />
              <SummaryCard
                label="Yield earned"
                value={formatCurrency(summary.yieldNgn, "NGN")}
                note="Investment income"
                icon={<Coins className="size-4" />}
              />
              <SummaryCard
                label="Estimated tax"
                value={formatCurrency(summary.estimatedTaxNgn, "NGN")}
                note="Advisory, Nigeria"
                icon={<Receipt className="size-4" />}
              />
            </div>

            <div className="rounded-xl border border-line bg-secondary/40 px-3.5 py-3 text-[12px] leading-5 text-muted-foreground">
              <p className="m-0">
                Advisory only — this is an estimate, not a tax filing. Yield is counted as investment income; received and
                sent tokens, including swaps, are transfers of your own assets. A 1.5% stamp duty can apply to a token-to-naira
                conversion, so{" "}
                <span className="font-medium text-foreground">{formatCurrency(summary.stampDutyNgn, "NGN")}</span> is shown
                for reference and is not added to the tax figure.
              </p>
            </div>

            <Card size="sm" className="border border-line/70 bg-card">
              <CardHeader className="flex-row items-center justify-between gap-3">
                <CardTitle className="text-[13px]">Transactions</CardTitle>
                <span className="text-[11px] font-medium text-faint">{ATTRIBUTION}</span>
              </CardHeader>
              <CardContent className="flex flex-col gap-0 p-0">
                <div className="hidden grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.2fr)] gap-3 border-y border-line/70 px-4 py-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint sm:grid">
                  <span>Token</span>
                  <span>Amount</span>
                  <span>Price at the time</span>
                  <span className="text-right">Value</span>
                </div>
                <ul className="m-0 list-none divide-y divide-line/60 p-0">
                  {rows.map((row) => (
                    <li key={row.id} className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.2fr)] sm:items-center sm:gap-3">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={`flex size-7 shrink-0 items-center justify-center rounded-full ${
                            row.direction === "out" ? "bg-warning-soft text-warning" : "bg-success-soft text-success"
                          }`}
                        >
                          {row.direction === "out" ? <ArrowUpRight className="size-3.5" /> : <ArrowDownLeft className="size-3.5" />}
                        </span>
                        <div className="min-w-0">
                          <p className="m-0 truncate text-[13px] font-medium text-foreground">{row.symbol}</p>
                          <p className="m-0 truncate text-[11px] text-faint">
                            {TYPE_LABEL[row.type]} · {shortDate(row.occurredAt)}
                          </p>
                        </div>
                      </div>

                      <div className="min-w-0">
                        <p className="m-0 text-[12px] tabular-nums text-foreground">{amountLabel(row.amount, row.symbol)}</p>
                        <p className="m-0 truncate text-[10px] text-faint" title={row.tokenAddress}>
                          {row.tokenAddress.slice(0, 4)}…{row.tokenAddress.slice(-4)}
                        </p>
                      </div>

                      <div className="min-w-0">
                        {row.priceAvailable && row.priceUsd !== null ? (
                          <>
                            <p className="m-0 text-[12px] tabular-nums text-foreground">{formatCurrency(row.priceUsd, "USD")}</p>
                            <p className="m-0 text-[10px] text-faint">
                              {row.priceSource === "coingecko-onchain" ? "Onchain OHLCV" : "CoinGecko history"}
                            </p>
                          </>
                        ) : (
                          <div className="flex flex-col gap-1">
                            <span className="text-[11px] font-medium text-warning">Price unavailable</span>
                            <div className="flex items-center gap-1">
                              <Input
                                aria-label={`Price in USD for ${row.symbol}`}
                                inputMode="decimal"
                                placeholder="USD price"
                                value={manualInputs[row.id] ?? ""}
                                onChange={(event) => setManualInputs((current) => ({ ...current, [row.id]: event.target.value }))}
                                className="h-7 px-2 text-[11px]"
                              />
                              <Button
                                variant="secondary"
                                size="small"
                                disabled={applyingPrice === row.id || !Number(manualInputs[row.id])}
                                onClick={() => void applyManualPrice(row)}
                              >
                                {applyingPrice === row.id ? "…" : "Apply"}
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="text-left sm:text-right">
                        {row.valueNgn !== null ? (
                          <p className="m-0 text-[13px] font-medium tabular-nums text-foreground">{formatCurrency(row.valueNgn, "NGN")}</p>
                        ) : (
                          <p className="m-0 text-[12px] text-faint">—</p>
                        )}
                        {row.valueUsd !== null ? (
                          <p className="m-0 text-[10px] text-faint">{formatCurrency(row.valueUsd, "USD")}</p>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
                {rows.length === 0 ? (
                  <p className="m-0 px-4 py-8 text-center text-[12px] text-muted-foreground">
                    No token movements found in the last 12 months.
                  </p>
                ) : null}
              </CardContent>
            </Card>

            <p className="m-0 text-[11px] leading-5 text-faint">{result.tax.notes[0]}</p>
          </>
        ) : null}

        {!result && !importing && !error ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-line px-4 py-10 text-center">
            <span className="flex size-9 items-center justify-center rounded-full bg-secondary text-muted-foreground">
              <Wallet className="size-4" aria-hidden="true" />
            </span>
            <p className="m-0 text-[13px] font-medium text-foreground">Nothing imported yet</p>
            <p className="m-0 max-w-sm text-[12px] leading-5 text-muted-foreground">
              Import a wallet to see totals, yield and an advisory Nigeria tax estimate. Long-tail tokens without a listed
              price are flagged so you can enter one yourself.
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
