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
