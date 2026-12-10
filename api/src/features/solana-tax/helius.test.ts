import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A configured Alchemy key is not proof Solana is enabled on that app. When it
 * is not, the provider answers an empty page instead of an error, and the tax
 * page used to take that as "this wallet has no activity" — every total stayed
 * at zero even though the public RPC had the wallet's transactions.
 */

vi.setConfig({ testTimeout: 30_000 });

const ADDRESS = "2f6LxotGVZ3KzvAN3NjJwJSM32WJEkt6uBGEA5YKGEqK";
const ALCHEMY_URL = "https://solana-mainnet.example/v2/test";
const CUTOFF = 1_700_000_000;

let alchemyCalls = 0;
let rpcCalls = 0;

beforeEach(() => {
  alchemyCalls = 0;
  rpcCalls = 0;
  vi.resetModules();
  process.env.ALCHEMY_SOLANA_API_URL = ALCHEMY_URL;
  process.env.ALCHEMY_API_KEY = "test";
  delete process.env.SOLANA_RPC_KEY;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.ALCHEMY_SOLANA_API_URL;
  delete process.env.ALCHEMY_API_KEY;
});

describe("solana history fallback", () => {
  it("reads public RPC when Alchemy reports Solana is not enabled", async () => {
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("solana-mainnet.example")) {
        alchemyCalls += 1;
        return new Response(JSON.stringify({ error: { message: "Alchemy Solana is not enabled for this app." } }), {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }

      rpcCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method: string;
      };
      const result =
        body.method === "getSignaturesForAddress"
          ? [{ signature: "sig-1", blockTime: CUTOFF + 60 }]
          : {
              blockTime: CUTOFF + 60,
              meta: { err: null, preBalances: [1_000_000_000], postBalances: [500_000_000] },
              transaction: { message: { accountKeys: [ADDRESS] } },
            };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const { fetchSolanaTransfers } = await import("./helius.js");
    const { transfers, provider } = await fetchSolanaTransfers(ADDRESS, CUTOFF);

    expect(alchemyCalls).toBe(2);
    expect(rpcCalls).toBe(2);
    expect(provider).toBe("public-rpc");
    expect(transfers).toHaveLength(1);
    expect(transfers[0]).toMatchObject({ hash: "sig-1", asset: "SOL", value: 0.5, from: ADDRESS, to: "" });
    expect(transfers[0]?.metadata?.blockTimestamp).toBe(CUTOFF + 60);
  });
});

/**
 * Two things the totals depended on and neither was true:
 *
 * 1. A signature that only paid a fee is not a transfer. Active addresses sign
 *    hundreds of those a day, and each one used to land in "money out" as a
 *    kobo-sized row.
 * 2. A public RPC that rate-limits mid-read used to answer "this wallet has ten
 *    transactions" for a wallet with hundreds. Failures now retry, and whatever
 *    is still missing has to be reported as missing rather than as absent.
 */
describe("public RPC history", () => {
  const ok = (result: unknown) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const signatures = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ signature: `sig-${index}`, blockTime: CUTOFF + 60 + index }));

  /** A transaction that moved nothing: the wallet only signed and paid 5,000 lamports. */
  const feeOnly = {
    blockTime: CUTOFF + 60,
    meta: { err: null, fee: 5_000, preBalances: [1_000_000_000], postBalances: [999_995_000] },
    transaction: { message: { accountKeys: [ADDRESS] } },
  };

  it("does not record a signature that only paid the fee", async () => {
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string };
      if (String(url).includes("solana-mainnet.example")) return ok({ transfers: [] });
      return body.method === "getSignaturesForAddress" ? ok(signatures(2)) : ok(feeOnly);
    });

    const { fetchSolanaTransfers } = await import("./helius.js");
    const { transfers } = await fetchSolanaTransfers(ADDRESS, CUTOFF);
    expect(transfers).toHaveLength(0);
  });

  it("retries a rate-limited call instead of dropping the transaction", async () => {
    let attempts = 0;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes("solana-mainnet.example")) return ok({ transfers: [] });
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string };
      if (body.method === "getSignaturesForAddress") return ok(signatures(1));
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: { message: "Too many requests for a specific RPC call" } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
      return ok({
        blockTime: CUTOFF + 60,
        meta: { err: null, fee: 5_000, preBalances: [0], postBalances: [1_000_000_000] },
        transaction: { message: { accountKeys: [ADDRESS] } },
      });
    });

    const { fetchSolanaTransfers } = await import("./helius.js");
    const { transfers } = await fetchSolanaTransfers(ADDRESS, CUTOFF);

    expect(attempts).toBeGreaterThan(1);
    expect(transfers).toHaveLength(1);
    // The transfer was 1 SOL; the 5,000-lamport signature fee is separate, so
    // the amount that moved is the delta plus the fee the wallet paid.
    expect(transfers[0]?.value).toBeCloseTo(1.000005, 9);
  });

  it("reports a capped read as incomplete instead of as the whole year", async () => {
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes("solana-mainnet.example")) return ok({ transfers: [] });
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string };
      // Always a full page, so the walk can never prove it reached the cutoff.
      return body.method === "getSignaturesForAddress"
        ? ok(Array.from({ length: 1000 }, (_, index) => ({ signature: `sig-${index}`, blockTime: CUTOFF + 60 + index })))
        : ok(feeOnly);
    });

    const { fetchWalletHistory } = await import("./helius.js");
    const history = await fetchWalletHistory(ADDRESS, CUTOFF, () => {});

    expect(history.coverage.provider).toBe("public-rpc");
    expect(history.coverage.fullHistory).toBe(false);
    expect(history.coverage.truncated).toBe(true);
  });
});
