import { z } from "zod";
import { readEnv } from "./env";
import { fetchJson } from "./http";
import { suiNetwork } from "./sui-network";

// NEAR Intents 1Click API client. Endpoints and fields per
// https://docs.near-intents.org/integration/distribution-channels/1click-api
// (see docs/DECISIONS.md for the quoted lines). Asset IDs are never typed by
// hand: they come from GET /v0/tokens.

export const TokenSchema = z.looseObject({
  assetId: z.string(),
  decimals: z.number().int(),
  blockchain: z.string(),
  symbol: z.string(),
  price: z.union([z.string(), z.number()]).optional(),
  priceUpdatedAt: z.string().optional(),
  contractAddress: z.string().optional(),
});
export type Token = z.infer<typeof TokenSchema>;

export const SwapType = z.enum(["EXACT_INPUT", "EXACT_OUTPUT", "FLEX_INPUT", "ANY_INPUT"]);

export const QuoteRequestSchema = z.object({
  dry: z.boolean(),
  swapType: SwapType,
  slippageTolerance: z.number().int(),
  originAsset: z.string(),
  depositType: z.enum(["ORIGIN_CHAIN", "INTENTS", "CONFIDENTIAL_INTENTS"]),
  destinationAsset: z.string(),
  amount: z.string().regex(/^\d+$/, "amount must be an integer string in smallest units"),
  refundTo: z.string(),
  refundType: z.enum(["ORIGIN_CHAIN", "INTENTS", "CONFIDENTIAL_INTENTS"]),
  recipient: z.string(),
  recipientType: z.enum(["DESTINATION_CHAIN", "INTENTS", "CONFIDENTIAL_INTENTS"]),
  deadline: z.string(),
  referral: z.string().optional(),
  quoteWaitingTimeMs: z.number().int().optional(),
  appFees: z.array(z.object({ recipient: z.string(), fee: z.number().int() })).optional(),
  confidentiality: z.enum(["public", "basic", "advanced"]).optional(),
  // OpenAPI QuoteRequest.depositMode: "`SIMPLE` - usual deposit with only deposit address. `MEMO` - some chains will
  // **REQUIRE** the `memo` together with `depositAddress`" (default SIMPLE).
  depositMode: z.enum(["SIMPLE", "MEMO"]).optional(),
});
export type QuoteRequest = z.infer<typeof QuoteRequestSchema>;

/** The request as 1Click echoes it back (QuoteResponse.quoteRequest): where the swap really delivers, and refunds. */
export const QuoteRequestEchoSchema = z.looseObject({
  recipient: z.string().optional(),
  recipientType: z.string().optional(),
  destinationAsset: z.string().optional(),
  originAsset: z.string().optional(),
  refundTo: z.string().optional(),
  refundType: z.string().optional(),
  depositType: z.string().optional(),
  depositMode: z.string().optional(),
  swapType: z.string().optional(),
  amount: z.string().optional(),
});
export type QuoteRequestEcho = z.infer<typeof QuoteRequestEchoSchema>;

export const QuoteResponseSchema = z.looseObject({
  correlationId: z.string().optional(),
  timestamp: z.string().optional(),
  signature: z.string().optional(),
  quoteRequest: QuoteRequestEchoSchema.optional(),
  quote: z.looseObject({
    depositAddress: z.string().optional(),
    depositMemo: z.string().nullable().optional(),
    amountIn: z.string(),
    amountInFormatted: z.string().optional(),
    minAmountIn: z.string().optional(),
    maxAmountIn: z.string().optional(),
    amountOut: z.string(),
    amountOutFormatted: z.string().optional(),
    minAmountOut: z.string().optional(),
    deadline: z.string().optional(),
    timeEstimate: z.number().optional(),
    withdrawFee: z.string().optional(),
    refundFee: z.string().optional(),
  }),
});
export type QuoteResponse = z.infer<typeof QuoteResponseSchema>;

export const SwapStatus = z.enum([
  "PENDING_DEPOSIT",
  "KNOWN_DEPOSIT_TX",
  "PROCESSING",
  "SUCCESS",
  "INCOMPLETE_DEPOSIT",
  "REFUNDED",
  "FAILED",
]);
export type SwapStatus = z.infer<typeof SwapStatus>;
export const TERMINAL_STATUSES: ReadonlySet<SwapStatus> = new Set([
  "SUCCESS",
  "INCOMPLETE_DEPOSIT",
  "REFUNDED",
  "FAILED",
]);

const TxHashSchema = z.looseObject({ hash: z.string(), explorerUrl: z.string().optional() });

export const StatusResponseSchema = z.looseObject({
  correlationId: z.string().optional(),
  status: SwapStatus,
  updatedAt: z.string().optional(),
  // OpenAPI GetExecutionStatusResponse.quoteResponse: "Quote response from the original request".
  quoteResponse: z.looseObject({ quoteRequest: QuoteRequestEchoSchema.optional() }).optional(),
  swapDetails: z
    .looseObject({
      nearTxHashes: z.array(z.string()).optional(),
      amountOut: z.string().optional(),
      originChainTxHashes: z.array(TxHashSchema).optional(),
      destinationChainTxHashes: z.array(TxHashSchema).optional(),
      refundedAmount: z.string().optional(),
      refundReason: z.string().optional(),
      depositedAmount: z.string().optional(),
    })
    .optional(),
});
export type StatusResponse = z.infer<typeof StatusResponseSchema>;

function headers(): Record<string, string> {
  const { ONECLICK_API_KEY } = readEnv();
  const h: Record<string, string> = { "Content-Type": "application/json" };
  // OpenAPI: "X-API-Key ... API key for partner authentication (recommended)";
  // Authorization: Bearer is "legacy".
  if (ONECLICK_API_KEY) h["X-API-Key"] = ONECLICK_API_KEY;
  return h;
}

const base = () => readEnv().ONECLICK_BASE_URL.replace(/\/$/, "");

export async function getTokens(): Promise<Token[]> {
  return fetchJson(`${base()}/v0/tokens`, z.array(TokenSchema), { headers: headers() });
}

/** Finds a token by symbol and chain; throws if it is missing or ambiguous. */
export function findToken(tokens: Token[], symbol: string, blockchain: string): Token {
  const hits = tokens.filter(
    (t) => t.symbol.toLowerCase() === symbol.toLowerCase() && t.blockchain === blockchain,
  );
  if (hits.length !== 1) {
    throw new Error(`Expected exactly one ${symbol} on ${blockchain} in /v0/tokens, found ${hits.length}`);
  }
  return hits[0];
}

export async function getQuote(req: QuoteRequest): Promise<QuoteResponse> {
  const body = QuoteRequestSchema.parse(req);
  return fetchJson(`${base()}/v0/quote`, QuoteResponseSchema, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(body),
    timeoutMs: 30_000,
  });
}

export async function getStatus(depositAddress: string, depositMemo?: string): Promise<StatusResponse> {
  const q = new URLSearchParams({ depositAddress });
  if (depositMemo) q.set("depositMemo", depositMemo);
  return fetchJson(`${base()}/v0/status?${q}`, StatusResponseSchema, { headers: headers() });
}

// --- Sui edition: paying people on other chains (mainnet only) ------------------------------------------------------

/**
 * Circle's USDC on Sui as 1Click names it (live GET /v0/tokens, 6 Dec 2026: blockchain "sui", symbol "USDC",
 * decimals 6, contractAddress 0xdba34672…::usdc::USDC, the mainnet coin type in lib/sui-network.ts).
 */
export const SUI_USDC_ONECLICK = "nep141:sui-c1b81ecaf27933252d31a963bc5e9458f13c18ce.omft.near";

/** A payment's reference to its 1Click delivery: `1click:<deposit address>` (lib/pay.ts, lib/agent-account/sui.ts). */
export const ONECLICK_REF = "1click:";

export const ONECLICK_MAINNET_ONLY = "Paying people on other chains starts when Bursr on Sui goes live.";

/** How long a live quote's deposit address takes money (our request's `deadline`). */
export const SUI_QUOTE_DEADLINE_MS = 20 * 60_000;

/** A live (non-dry) quote from the Sui vault to someone on another chain: where to pay and how much, as 1Click said. */
export interface LiveSuiQuote {
  /** The Sui address the vault pays (depositType ORIGIN_CHAIN). */
  depositAddress: string;
  /** SIMPLE mode has none; a memo the vault can't send would lose the money. */
  depositMemo: string | null;
  /** Sui USDC the vault pays (smallest units): the input with its slippage buffer; any excess is refunded to the vault. */
  amountIn: bigint;
  minAmountIn: bigint;
  /** What the person receives, in their token's smallest units (EXACT_OUTPUT). */
  amountOut: bigint;
  /** The quote's own deadline (or ours): after it the deposit address stops taking money. */
  deadline: string;
  /** The request as 1Click echoed it: where the money really goes, and where refunds go. Null if it didn't say. */
  echo: QuoteRequestEcho | null;
  correlationId: string | null;
  /** 1Click's signature over the quote for this deposit address, and the timestamp it derived the address from. */
  signature: string | null;
  timestamp: string | null;
  timeEstimateSec: number;
  /**
   * The whole answer as 1Click sent it. OpenAPI QuoteResponse.signature: "Must be saved on the client side (along with
   * the whole quote) in order to resolve any disputes or mistakes." lib/pay.ts keeps it on the item and in its record.
   */
  raw: QuoteResponse;
}

export type LiveSuiQuoteResult = { ok: true; quote: LiveSuiQuote } | { ok: false; reason: string };

/**
 * True when this build's Sui network is mainnet: SUI_NETWORK=mainnet with the mainnet switch on (SUI_ALLOW_MAINNET=1).
 * Checked by name; without the switch suiNetwork() refuses mainnet, and that refusal reads as false here.
 */
export function onSuiMainnet(): boolean {
  try {
    return suiNetwork().network === "mainnet";
  } catch {
    return false;
  }
}

/**
 * A live 1Click quote that pays `payout` exactly `amountOut` from the Sui vault, with refunds going back to the vault
 * (`refundTo`, its object address). Refused unless the Sui edition runs on mainnet: 1Click has no testnet, and a live
 * quote hands out a real deposit address. Nothing here pays: lib/pay.ts checks the quote, then the vault pays it.
 */
export async function liveQuoteFromSui(
  { payout, amountOut, refundTo }: { payout: { token: { assetId: string }; address: string }; amountOut: bigint; refundTo: string },
  now = new Date(),
): Promise<LiveSuiQuoteResult> {
  if (!onSuiMainnet()) return { ok: false, reason: ONECLICK_MAINNET_ONLY };
  if (amountOut <= 0n) return { ok: false, reason: "Nothing to pay." };
  // A live quote hands out where money goes: only over a secure connection.
  if (!isHttps(readEnv().ONECLICK_BASE_URL)) return { ok: false, reason: "Bursr only asks the exchange service for a live price over a secure connection (https)." };
  const deadline = new Date(now.getTime() + SUI_QUOTE_DEADLINE_MS).toISOString();
  let res: QuoteResponse;
  try {
    res = await getQuote({
      dry: false,
      swapType: "EXACT_OUTPUT",
      slippageTolerance: readEnv().ONECLICK_SLIPPAGE_BPS,
      originAsset: SUI_USDC_ONECLICK,
      depositType: "ORIGIN_CHAIN",
      destinationAsset: payout.token.assetId,
      amount: amountOut.toString(),
      refundTo,
      refundType: "ORIGIN_CHAIN",
      recipient: payout.address,
      recipientType: "DESTINATION_CHAIN",
      deadline,
      depositMode: "SIMPLE",
      quoteWaitingTimeMs: 3000,
    });
  } catch (e) {
    return { ok: false, reason: `No price quote: ${oneClickErrorMessage(e)}` };
  }
  const q = res.quote;
  const int = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? BigInt(v) : null);
  const amountIn = int(q.amountIn);
  const out = int(q.amountOut);
  if (!q.depositAddress || amountIn === null || out === null) return { ok: false, reason: "The exchange service's answer didn't say where or how much to pay." };
  return {
    ok: true,
    quote: {
      depositAddress: q.depositAddress,
      depositMemo: q.depositMemo ?? null,
      amountIn,
      minAmountIn: int(q.minAmountIn) ?? amountIn,
      amountOut: out,
      deadline: q.deadline ?? deadline,
      echo: res.quoteRequest ?? null,
      correlationId: res.correlationId ?? null,
      signature: res.signature ?? null,
      timestamp: res.timestamp ?? null,
      timeEstimateSec: q.timeEstimate ?? 60,
      raw: res,
    },
  };
}

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

/** The 1Click error's own message when it sent one, else the HTTP one. */
export function oneClickErrorMessage(e: unknown): string {
  const body = (e as { body?: string }).body;
  let message = e instanceof Error ? e.message : String(e);
  try {
    message = (JSON.parse(body ?? "") as { message?: string }).message ?? message;
  } catch {
    /* keep the HTTP message */
  }
  return message;
}

// --- Sui edition: naira in, from USDC on Stellar to the Sui vault (mainnet only) --------------------------------------

/**
 * Circle's USDC on Stellar as 1Click names it (live GET /v0/tokens, 8 Dec 2026: blockchain "stellar", symbol "USDC",
 * decimals 7, contractAddress GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN, Circle's mainnet issuer in
 * lib/stellar-network.ts).
 */
export const STELLAR_USDC_ONECLICK = "nep245:v2_1.omni.hot.tg:1100_111bzQBB65GxAPAVoxqmMcgYo5oS3txhqs1Uh1cgahKQUeTUq1TJu";

/** A quote that moves Stellar USDC (7 decimals) from Bursr's Stellar fee account to the Sui vault (6 decimals). */
export interface StellarToSuiQuote {
  /** Live quotes only: the Stellar account the fee account pays (depositType ORIGIN_CHAIN), and the memo it must carry. */
  depositAddress: string | null;
  depositMemo: string | null;
  /** Stellar USDC units the fee account pays (EXACT_INPUT: exactly what was asked). */
  amountIn: bigint;
  /** Sui USDC units the vault should get, and the least it will get after slippage. */
  amountOut: bigint;
  minAmountOut: bigint;
  deadline: string | null;
  echo: QuoteRequestEcho | null;
  correlationId: string | null;
  signature: string | null;
  timestamp: string | null;
  timeEstimateSec: number;
  /** The whole answer, kept with its signature ("Must be saved on the client side (along with the whole quote)"). */
  raw: QuoteResponse;
}

export type StellarToSuiQuoteResult = { ok: true; quote: StellarToSuiQuote } | { ok: false; reason: string };

/**
 * A 1Click quote for `amountIn` Stellar USDC units, EXACT_INPUT, delivered to `recipient` (the Sui vault's object id)
 * on Sui, with refunds back to `refundTo` (Bursr's Stellar fee account) on Stellar. Stellar deposits take a memo
 * (OpenAPI QuoteRequest.depositMode: "some (for example `stellar`) only `MEMO`"), so depositMode is MEMO. A dry quote
 * only prices it (no deposit address); a live one hands out a real deposit address, so it is refused unless the Sui
 * edition runs on mainnet, and only asked for over https. Nothing here pays: lib/sui-naira-in.ts checks the quote, then
 * the fee account pays it.
 */
export async function quoteStellarToSui(
  { dry, amountIn, recipient, refundTo }: { dry: boolean; amountIn: bigint; recipient: string; refundTo: string },
  now = new Date(),
): Promise<StellarToSuiQuoteResult> {
  if (!dry && !onSuiMainnet()) return { ok: false, reason: ONECLICK_MAINNET_ONLY };
  if (amountIn <= 0n) return { ok: false, reason: "Nothing to move." };
  if (!dry && !isHttps(readEnv().ONECLICK_BASE_URL)) return { ok: false, reason: "Bursr only asks the exchange service for a live price over a secure connection (https)." };
  const deadline = new Date(now.getTime() + SUI_QUOTE_DEADLINE_MS).toISOString();
  let res: QuoteResponse;
  try {
    res = await getQuote({
      dry,
      swapType: "EXACT_INPUT",
      slippageTolerance: readEnv().ONECLICK_SLIPPAGE_BPS,
      originAsset: STELLAR_USDC_ONECLICK,
      depositType: "ORIGIN_CHAIN",
      destinationAsset: SUI_USDC_ONECLICK,
      amount: amountIn.toString(),
      refundTo,
      refundType: "ORIGIN_CHAIN",
      recipient,
      recipientType: "DESTINATION_CHAIN",
      deadline,
      depositMode: "MEMO",
      quoteWaitingTimeMs: 3000,
    });
  } catch (e) {
    return { ok: false, reason: `No price quote: ${oneClickErrorMessage(e)}` };
  }
  const q = res.quote;
  const int = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? BigInt(v) : null);
  const inUnits = int(q.amountIn);
  const out = int(q.amountOut);
  if (inUnits === null || out === null || (!dry && !q.depositAddress)) return { ok: false, reason: "The exchange service's answer didn't say where or how much to pay." };
  return {
    ok: true,
    quote: {
      depositAddress: q.depositAddress ?? null,
      depositMemo: q.depositMemo ?? null,
      amountIn: inUnits,
      amountOut: out,
      minAmountOut: int(q.minAmountOut) ?? out,
      deadline: dry ? null : (q.deadline ?? deadline),
      echo: res.quoteRequest ?? null,
      correlationId: res.correlationId ?? null,
      signature: res.signature ?? null,
      timestamp: res.timestamp ?? null,
      timeEstimateSec: q.timeEstimate ?? 60,
      raw: res,
    },
  };
}
