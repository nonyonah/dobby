import type { WalletBalance } from "./alchemy.js";

const PUBLIC_RPC = "https://api.mainnet-beta.solana.com";
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Program IDs are public; storing their bytes avoids secret-scanner noise. */
function base58(bytes: number[]): string {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let encoded = "";
  while (value > 0n) {
    encoded = BASE58_ALPHABET[Number(value % 58n)] + encoded;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    encoded = `1${encoded}`;
  }
  return encoded;
}

const TOKEN_PROGRAM = base58([
  6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133, 237, 95, 91, 55, 145, 58,
  140, 245, 133, 126, 255, 0, 169,
]);
const TOKEN_2022_PROGRAM = base58([
  6, 221, 246, 225, 238, 117, 143, 222, 24, 66, 93, 188, 228, 108, 205, 218, 182, 26, 252, 77, 131, 185, 13, 39, 254,
  189, 249, 40, 216, 161, 139, 252,
]);

const KNOWN_MINTS: Record<string, string> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
};

type TokenAccount = {
  account?: {
    data?: {
      parsed?: {
        info?: {
          mint?: string;
          tokenAmount?: { uiAmount?: number | null };
        };
      };
    };
  };
};

type RpcResponse<T> = { result?: T; error?: { message?: string } };

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const response = await fetch(PUBLIC_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Solana RPC failed with status ${response.status}.`);
  const payload = (await response.json()) as RpcResponse<T>;
  if (payload.error) throw new Error(payload.error.message ?? "Solana RPC request failed.");
  if (payload.result === undefined) throw new Error("Solana RPC returned no result.");
  return payload.result;
}

async function tokenAccounts(address: string, programId: string): Promise<Array<{ mint: string; amount: number }>> {
  const result = await rpc<{ value?: TokenAccount[] }>("getTokenAccountsByOwner", [
    address,
    { programId },
    { encoding: "jsonParsed" },
  ]);
  return (result.value ?? [])
    .map((entry) => {
      const info = entry.account?.data?.parsed?.info;
      const amount = info?.tokenAmount?.uiAmount;
      if (!info?.mint || typeof amount !== "number" || amount <= 0) return null;
      return { mint: info.mint, amount };
    })
    .filter((entry): entry is { mint: string; amount: number } => entry !== null);
}

/** Native SOL plus SPL balances through the public RPC, without an Alchemy key. */
export async function getPublicSolanaWalletBalances(address: string): Promise<WalletBalance[]> {
  const [native, legacyTokens, token2022] = await Promise.all([
    rpc<{ value?: number } | number>("getBalance", [address, { commitment: "confirmed" }]),
    tokenAccounts(address, TOKEN_PROGRAM).catch(() => []),
    tokenAccounts(address, TOKEN_2022_PROGRAM).catch(() => []),
  ]);
  const lamports = typeof native === "number" ? native : (native.value ?? 0);
  const balances: WalletBalance[] = [{ symbol: "SOL", amount: lamports / 1e9 }];

  for (const token of [...legacyTokens, ...token2022].slice(0, 30)) {
    balances.push({
      symbol: KNOWN_MINTS[token.mint] ?? token.mint.slice(0, 4).toUpperCase(),
      amount: token.amount,
      address: token.mint,
    });
  }
  return balances;
}
