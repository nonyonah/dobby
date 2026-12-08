"use client";

import { useEffect, useMemo, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { formatCurrency } from "@/lib/format";
import type { SolanaTaxResult, WalletRecord } from "./types";

const ATTRIBUTION = "Data by Coingecko API";

function shortDate(value: string): string {
  return new Date(value).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

function amountLabel(amount: number, symbol: string): string {
  const formatted = amount >= 1 ? amount.toLocaleString("en-US", { maximumFractionDigits: 4 }) : amount.toPrecision(4);
  return `${formatted} ${symbol}`;
}

function TaxStat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="min-w-0">
      <p className="m-0 text-[10px] font-semibold uppercase tracking-[0.08em] text-faint">{label}</p>
      <p className="m-0 mt-1 text-[16px] font-semibold tabular-nums tracking-[-0.01em] text-foreground">{value}</p>
      {note ? <p className="m-0 text-[10px] leading-4 text-faint">{note}</p> : null}
    </div>
  );
}

/**
 * Historical CoinGecko pricing and an advisory Nigeria estimate for a connected
 * Solana wallet. It reads the wallet the user already added through Connect
 * wallet — there is no separate import step.
 */
export function WalletTaxPanel({ walletId }: { walletId: string }) {
  const api = useApi();
  const [data, setData] = useState<SolanaTaxResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [overrides, setOverrides] = useState<Record<string, number>>({});
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [taxEstimate, setTaxEstimate] = useState<number | null>(null);
  const [applying, setApplying] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);
    setOverrides({});
    setInputs({});
    setTaxEstimate(null);

    void api
      .get<{ data: SolanaTaxResult }>(`/v1/solana-tax/${walletId}`, { timeoutMs: 90_000 })
      .then((response) => {
        if (!cancelled) setData(response.data);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : "Could not price this wallet.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [api, walletId]);

  const rows = useMemo(() => {
    if (!data) return [];
    const rate = data.ngnPerUsd ?? 0;
    return data.records.map((record) => {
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
  }, [data, overrides]);

  const summary = useMemo(() => {
    if (!data) return null;
    if (Object.keys(overrides).length === 0) {
      return { ...data.summary, estimatedTaxNgn: taxEstimate ?? data.summary.estimatedTaxNgn };
    }
    const next = { ...data.summary, totalInNgn: 0, totalOutNgn: 0, yieldNgn: 0, conversionsNgn: 0 };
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
    next.estimatedTaxNgn = taxEstimate ?? data.summary.estimatedTaxNgn;
    return next;
  }, [data, rows, overrides, taxEstimate]);

  const applyPrice = async (record: WalletRecord) => {
    const entered = Number(inputs[record.id]);
    if (!Number.isFinite(entered) || entered <= 0 || !data) return;
    const nextOverrides = { ...overrides, [record.id]: entered };
    setOverrides(nextOverrides);

    if (record.type !== "yield" || !data.ngnPerUsd) return;
    const totalYield = data.records.reduce((sum, row) => {
      if (row.type !== "yield") return sum;
      const override = nextOverrides[row.id];
      if (override !== undefined) return sum + row.amount * override * data.ngnPerUsd!;
      return row.priceAvailable ? sum + (row.valueNgn ?? 0) : sum;
    }, 0);

    setApplying(record.id);
    try {
      const response = await api.post<{ data: { estimatedTaxNgn: number } }>("/v1/solana-tax/estimate", { yieldNgn: totalYield });
      setTaxEstimate(response.data.estimatedTaxNgn);
    } finally {
      setApplying(null);
    }
  };

  if (loading) {
    return (
      <Card size="sm" className="border border-line/70">
        <CardContent className="flex items-center justify-between gap-3 py-4">
          <div>
            <p className="m-0 text-[13px] font-medium text-foreground">Pricing on-chain activity with CoinGecko…</p>
            <p className="m-0 mt-0.5 text-[11px] text-muted-foreground">Reading the last 12 months and estimating tax.</p>
          </div>
          <span className="size-4 animate-spin rounded-full border-2 border-line border-t-primary" aria-hidden="true" />
        </CardContent>
      </Card>
    );
  }

  if (error) {
    return (
      <Card size="sm" className="border border-line/70">
        <CardContent className="py-3">
          <p className="m-0 text-[12px] font-medium text-foreground">Tax estimate unavailable</p>
          <p className="m-0 mt-0.5 text-[11px] leading-5 text-muted-foreground">{error}</p>
        </CardContent>
      </Card>
    );
  }

  if (!data || !summary) return null;

  const unpriced = rows.filter((row) => !row.priceAvailable);

  return (
    <Card size="sm" className="border border-line/70 bg-card">
      <CardHeader className="flex-row items-start justify-between gap-3">
        <div>
          <CardTitle className="text-[13px]">Estimated tax</CardTitle>
          <p className="m-0 mt-0.5 text-[11px] text-muted-foreground">
            {data.tax.taxYearLabel} · {summary.transactionCount} movements
          </p>
        </div>
        <span className="text-[10px] font-medium text-faint">{ATTRIBUTION}</span>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <TaxStat label="Total in" value={formatCurrency(summary.totalInNgn, "NGN")} />
          <TaxStat label="Total out" value={formatCurrency(summary.totalOutNgn, "NGN")} />
          <TaxStat label="Yield" value={formatCurrency(summary.yieldNgn, "NGN")} note="Investment income" />
          <TaxStat label="Estimated tax" value={formatCurrency(summary.estimatedTaxNgn, "NGN")} note="Advisory, Nigeria" />
        </div>

        <p className="m-0 text-[11px] leading-5 text-muted-foreground">
          Advisory only, not a filing. Yield is taxed as investment income; received and sent tokens, including swaps, are
          transfers of your own assets. The 1.5% stamp-duty reference on conversions is{" "}
          <span className="font-medium text-foreground">{formatCurrency(summary.stampDutyNgn, "NGN")}</span> and is not
          added to the tax figure.
        </p>

        {unpriced.length > 0 ? (
          <div className="border-t border-line pt-3">
            <p className="m-0 text-[12px] font-medium text-foreground">
              {unpriced.length} movement{unpriced.length === 1 ? "" : "s"} need a price
            </p>
            <p className="m-0 mt-0.5 text-[11px] text-muted-foreground">
              CoinGecko has no quote for these long-tail tokens. Enter the USD price at the time to include them.
            </p>
            <ul className="m-0 mt-2 list-none space-y-2 p-0">
              {unpriced.map((row) => (
                <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line px-2.5 py-2">
                  <div className="min-w-0">
                    <p className="m-0 truncate text-[12px] font-medium text-foreground">
                      {row.symbol} · {amountLabel(row.amount, row.symbol)}
                    </p>
                    <p className="m-0 text-[10px] text-faint">
                      {shortDate(row.occurredAt)} · {row.type}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Input
                      aria-label={`Price in USD for ${row.symbol}`}
                      inputMode="decimal"
                      placeholder="USD price"
                      value={inputs[row.id] ?? ""}
                      onChange={(event) => setInputs((current) => ({ ...current, [row.id]: event.target.value }))}
                      className="h-7 w-24 px-2 text-[11px]"
                    />
                    <Button
                      variant="secondary"
                      size="small"
                      disabled={applying === row.id || !Number(inputs[row.id])}
                      onClick={() => void applyPrice(row)}
                    >
                      {applying === row.id ? "…" : "Apply"}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
