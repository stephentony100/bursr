import { createHmac, timingSafeEqual } from "node:crypto";
import { isValidSuiAddress, normalizeStructTag, normalizeSuiAddress } from "@mysten/sui/utils";
import { z } from "zod";
import { readEnv } from "./env";
import { suiNetwork } from "./sui-network";

// The one module that talks to Linq for Business (naira payouts). Typed
// responses, timeouts, Linq's own error words. Linq is mainnet only: every
// order moves real money. Docs: Linq's private "Linq B2B Offramp API"
// reference (llms-full.txt), 25 Nov 2026; Sui: the same docs, 7 Dec 2026.

/** Circle's USDC on Stellar mainnet, as Linq names it in `coinType`. */
export const LINQ_STELLAR_USDC = "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

export class LinqError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "LinqError";
  }
}

/**
 * Linq allows "10 orders per minute per API key" and answers 429 past it. True
 * for that answer, so a caller can wait and ask again (same idempotency key)
 * rather than treat it as a refusal.
 */
export function isRateLimited(e: unknown): e is LinqError {
  return e instanceof LinqError && e.status === 429;
}

/** The chains Bursr makes Linq cash-out orders on. */
export type LinqChain = "stellar" | "sui";

/**
 * A chain name as Linq writes it, or null if it isn't one Bursr uses. Orders
 * are made with `chain:"sui"`, and Linq's webhook example names a Sui order's
 * chain "usdsui", so both read as Sui.
 */
export function linqChain(chain: string | undefined): LinqChain | null {
  if (chain === "sui" || chain === "usdsui") return "sui";
  if (chain === "stellar") return "stellar";
  return null;
}

const Num = z.union([z.number(), z.string()]);

const Bank = z.object({ accountName: z.string().min(1) });
const Rate = z.object({ rate: Num });
const Offramp = z.object({
  id: z.string().min(1),
  walletAddress: z.string().min(1),
  coinType: z.string(),
  chain: z.string().optional(),
  amountStableCoin: Num,
  amountNGN: Num,
  rate: Num,
  status: z.string(),
  // The bank details, if Linq echoes them back: checked against what was asked (Sui).
  bankAccount: z.union([z.string(), z.number()]).transform(String).optional(),
  bankCode: z.union([z.string(), z.number()]).transform(String).optional(),
});
export type LinqOfframp = z.infer<typeof Offramp>;
const Status = z.object({ id: z.string(), status: z.string(), amountStableCoin: Num.optional(), amountNGN: Num.optional() });
export type LinqStatus = z.infer<typeof Status>;
const Trustline = z.object({ valid: z.boolean(), trustsUSDC: z.boolean() });
const Customer = z.object({ verified: z.boolean() });
const OnrampRate = z.union([z.number(), z.string()]);
const Onramp = z.object({
  orderId: z.string().min(1),
  accountNumber: z.string().min(1),
  bankName: z.string().min(1),
  accountName: z.string().default("Linq Onramp Payment"),
  amountNgn: Num,
  amountStableCoin: Num,
  fee: Num.optional(),
  expiresAt: z.string(),
  status: z.string(),
});
export type LinqOnramp = z.infer<typeof Onramp>;
// `txHash`: the Stellar payment that delivered the USDC, when Linq gives it. The webhook's payload names it `txHash`;
// the status reply may not carry it (unconfirmed until the first live order), so it is optional and checked on Horizon.
const OnrampStatus = z.object({ orderId: z.string(), status: z.string(), amount: Num.optional(), amountNgn: Num.optional(), txHash: z.string().nullish() });

/** The person behind a business, for Linq's KYC (docs: "Provision a customer"). `email` must be real. */
export interface LinqCustomer {
  customerRef: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
}

export interface OfframpRequest {
  chain?: "stellar";
  /** USDC to send, as a decimal string with at most 2 places (Linq rounds stablecoin amounts to cents). */
  amountStableCoin: string;
  bankAccount: string;
  bankCode: string;
  bankName: string;
  accountName: string;
  /** Where Linq returns the USDC if the bank payout fails: a Stellar G… account holding a USDC trustline. */
  refundAddress: string;
  customerRef: string;
  idempotencyKey: string;
}

/**
 * A cash-out order on Sui in USDC. `amount` is exactly one of: the naira the
 * person gets (kobo; Linq works out the USDC, rounded up) or the USDC to send
 * (6-decimal units, whole cents). The vault sends the USDC itself, so
 * `manualDeposit` is false.
 */
export interface SuiOfframpRequest {
  chain: "sui";
  amount: { ngnKobo: bigint } | { usdcUnits: bigint };
  bankAccount: string;
  bankCode: string;
  bankName: string;
  accountName: string;
  /** The business's vault object id: where Linq returns the USDC if the bank payout fails ("on the same chain as the order"). */
  refundAddress: string;
  customerRef: string;
  /** Required by Linq: "Sending the same key twice returns the original order". Sent as `sui:<key>`. */
  idempotencyKey: string;
}

/** A checked Sui order, with its amounts as integers: the USDC to send (rounded up) and the naira Linq pays out. */
export type LinqSuiOfframp = LinqOfframp & { chain: "sui"; usdcUnits: bigint; ngnKobo: bigint };

const SUI_USDC_DECIMALS = 6;
const NOT_SENT = "Nothing was sent.";

/** An integer amount as the decimal Linq reads (kobo as naira.kobo, USDC units as dollars). Exact: built as a decimal string. */
function decimalOf(units: bigint, decimals: number): number {
  const scale = 10n ** BigInt(decimals);
  return Number(`${units / scale}.${(units % scale).toString().padStart(decimals, "0")}`);
}

/** The body of a Sui order; a bad request is refused before anything is asked. The Sui practice provider (lib/ramp.ts) runs it too. */
export function suiOfframpBody(r: SuiOfframpRequest) {
  const a = r.amount as { ngnKobo?: unknown; usdcUnits?: unknown };
  const byNgn = typeof a.ngnKobo === "bigint";
  const byUsdc = typeof a.usdcUnits === "bigint";
  if (byNgn === byUsdc) throw new LinqError(`A naira payout order needs either the naira or the USDC amount, not both. ${NOT_SENT}`, 400);
  const units = (byNgn ? a.ngnKobo : a.usdcUnits) as bigint;
  if (units <= 0n) throw new LinqError(`A naira payout order needs an amount more than zero. ${NOT_SENT}`, 400);
  if (byUsdc && units % 10_000n !== 0n) throw new LinqError(`The naira service takes USDC in whole cents. ${NOT_SENT}`, 400);
  if (!isValidSuiAddress(r.refundAddress)) throw new LinqError(`The refund address for a Sui order must be a Sui address. ${NOT_SENT}`, 400);
  if (!r.idempotencyKey) throw new LinqError(`A naira payout order needs its payment key. ${NOT_SENT}`, 400);
  return {
    ...(byNgn ? { amountNGN: decimalOf(units, 2) } : { amountStableCoin: decimalOf(units, SUI_USDC_DECIMALS) }),
    chain: "sui",
    coin: "usdc", // Linq's default coin is usdsui; the vault holds USDC
    bankAccount: r.bankAccount,
    bankCode: r.bankCode,
    bankName: r.bankName,
    accountName: r.accountName,
    currency: "NGN",
    manualDeposit: false,
    refundAddress: r.refundAddress,
    customerRef: r.customerRef,
    // Sui orders have their own key space, so a key can never bring back another chain's order.
    idempotencyKey: `sui:${r.idempotencyKey}`,
  };
}

function sameType(a: string, b: string): boolean {
  try {
    return normalizeStructTag(a) === normalizeStructTag(b);
  } catch {
    return false;
  }
}

/**
 * Checks Linq's answer to a Sui order before any money moves ("Always read
 * `chain` and `coinType` back off the response rather than assuming"): Sui,
 * Circle's USDC on this network, a Sui deposit address, and the amount asked
 * for. The create answer must say `sui` exactly (that is what was asked). The Sui practice provider (lib/ramp.ts) runs
 * its made-up order through this too, so practice is held to the same checks.
 */
export function checkSuiOfframp(o: LinqOfframp, r: SuiOfframpRequest, usdcType: string): LinqSuiOfframp {
  // A reused key brings back the original order ("Sending the same key twice returns the original order"), which
  // may be past its 10-minute window or already paid: only an order still waiting for its money is paid.
  if (o.status !== "initiated") throw new LinqError(`That order has expired or moved on (the naira service says "${o.status}"). ${NOT_SENT}`, 409);
  if (o.chain !== "sui") throw new LinqError(`Linq gave an address on "${o.chain ?? "an unknown chain"}", not Sui. ${NOT_SENT}`, 502);
  if (!sameType(o.coinType, usdcType)) throw new LinqError(`The naira service asked for an asset other than Circle's USDC on Sui. ${NOT_SENT}`, 502);
  if (!isValidSuiAddress(o.walletAddress)) throw new LinqError(`The naira service's deposit address isn't a Sui address. ${NOT_SENT}`, 502);
  // Where the naira goes: if Linq says, it must be the very account asked for.
  if ((o.bankAccount !== undefined && o.bankAccount.trim() !== r.bankAccount) || (o.bankCode !== undefined && o.bankCode.trim() !== r.bankCode)) {
    throw new LinqError(`The naira service's order is for a different bank account than asked. ${NOT_SENT}`, 502);
  }
  const usdcUnits = usdcUnitsCeil(o.amountStableCoin, SUI_USDC_DECIMALS);
  if (usdcUnits <= 0n) throw new LinqError(`The naira service asked for no USDC. ${NOT_SENT}`, 502);
  // Exact naira: Linq's naira must be the kobo asked for, to the kobo. Exact USDC: Linq's naira (USDC times its rate) is shown, rounded down.
  const ngnKobo = decimalUnits(o.amountNGN, 2, "ngnKobo" in r.amount ? "exact" : "down");
  if ("ngnKobo" in r.amount) {
    if (ngnKobo !== r.amount.ngnKobo) throw new LinqError(`The naira service's order is for other naira than asked. ${NOT_SENT}`, 502);
    // Linq works out the USDC as ceil(naira / rate) to the cent: never more than a cent above the naira at its own rate.
    if (usdcUnits > usdcCeilForNaira(ngnKobo, o.rate) + 10_000n) throw new LinqError(`The naira service asked for more USDC than the naira is worth at its rate. ${NOT_SENT}`, 502);
  }
  if ("usdcUnits" in r.amount && usdcUnits !== r.amount.usdcUnits) throw new LinqError(`The naira service's order is for other USDC than asked. ${NOT_SENT}`, 502);
  return { ...o, chain: "sui", walletAddress: normalizeSuiAddress(o.walletAddress), usdcUnits, ngnKobo };
}

/** USDC units (6 decimals) for `ngnKobo` at `rate` naira per dollar, rounded up, in integers only. */
function usdcCeilForNaira(ngnKobo: bigint, rate: number | string): bigint {
  const { units: rateUnits, scale } = decimalParts(rate);
  if (rateUnits <= 0n) throw new LinqError(`The naira service's rate is ${String(rate)}. ${NOT_SENT}`, 502);
  // dollars = (kobo / 100) / (rateUnits / 10^scale); units = dollars * 10^6
  const num = ngnKobo * 10n ** BigInt(SUI_USDC_DECIMALS - 2) * 10n ** BigInt(scale);
  return (num + rateUnits - 1n) / rateUnits;
}

export function linqClient(cfg: { baseUrl: string; apiKey: string }) {
  async function call<T>(path: string, schema: z.ZodType<T>, init: { method?: string; body?: unknown; auth?: boolean } = {}): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (init.auth !== false) headers["X-API-Key"] = cfg.apiKey;
    const res = await fetch(`${cfg.baseUrl.replace(/\/$/, "")}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      const msg = json && typeof json === "object" && typeof (json as { message?: unknown }).message === "string" ? (json as { message: string }).message : `The naira service answered ${res.status}`;
      throw new LinqError(msg, res.status);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      // A success we can't read may still have done something (e.g. made an order): keep what came back.
      console.error(`[bursar] Linq ${init.method ?? "GET"} ${path.split("?")[0]} answered ${res.status} in an unexpected shape:`, text.slice(0, 2000));
      throw new LinqError("The naira service sent back something unexpected.", res.status);
    }
    return parsed.data;
  }

  /**
   * A cash-out order for an exact amount that Bursr's vault sends itself (so
   * `manualDeposit` stays false), checked before anything is sent: "funds sent
   * to an address on the wrong chain are unrecoverable".
   * - Stellar (the default): USDC on Stellar to a G… account.
   * - Sui: USDC on Sui to a 0x… address (SuiOfframpRequest, checkSuiOfframp). No trustline on Sui.
   */
  function createOfframp(r: OfframpRequest): Promise<LinqOfframp>;
  function createOfframp(r: SuiOfframpRequest): Promise<LinqSuiOfframp>;
  async function createOfframp(r: OfframpRequest | SuiOfframpRequest): Promise<LinqOfframp | LinqSuiOfframp> {
    if (r.chain === "sui") {
      // Everything the answer is checked against is read first: a build that can't check never makes an order.
      const usdcType = suiNetwork().usdcType;
      const body = suiOfframpBody(r);
      return checkSuiOfframp(await call("/b2b/offramp", Offramp, { method: "POST", body }), r, usdcType);
    }
    const o = await call("/b2b/offramp", Offramp, {
      method: "POST",
      body: {
        amountStableCoin: Number(r.amountStableCoin),
        chain: "stellar",
        coin: "usdc",
        bankAccount: r.bankAccount,
        bankCode: r.bankCode,
        bankName: r.bankName,
        accountName: r.accountName,
        currency: "NGN",
        manualDeposit: false,
        refundAddress: r.refundAddress,
        customerRef: r.customerRef,
        idempotencyKey: r.idempotencyKey,
      },
    });
    if (o.chain !== "stellar") throw new LinqError(`Linq gave an address on "${o.chain ?? "an unknown chain"}", not Stellar. Nothing was sent.`, 502);
    if (o.coinType !== LINQ_STELLAR_USDC) throw new LinqError("The naira service asked for an asset other than Circle's USDC. Nothing was sent.", 502);
    if (!/^G[A-Z2-7]{55}$/.test(o.walletAddress)) throw new LinqError("The naira service's deposit address isn't a Stellar account. Nothing was sent.", 502);
    return o;
  }

  return {
    /** Naira per US dollar of stablecoin, for display; the rate is locked when an order is made. */
    async rate(): Promise<number> {
      return cachedRate("/b2b/rate", async () => Number((await call("/b2b/rate", Rate, { auth: false })).rate));
    },
    /** The name on a Nigerian bank account. */
    async verifyBank(bankCode: string, accountNumber: string): Promise<string> {
      return (await call("/b2b/verifybank", Bank, { method: "POST", body: { bankCode, accountNumber } })).accountName;
    },
    createOfframp,
    async status(id: string): Promise<LinqStatus> {
      return call(`/b2b/status?id=${encodeURIComponent(id)}`, Status);
    },
    /** Registers the business's person with Linq (safe to repeat: same `customerRef` returns them unchanged). */
    async provisionCustomer(c: LinqCustomer): Promise<{ verified: boolean }> {
      const r = await call("/b2b/customers", Customer, { method: "POST", body: c });
      return { verified: r.verified };
    },
    /** Verifies their NIN ("One call … marks the customer verified immediately"). Bursr never stores the NIN. */
    async submitKyc(customerRef: string, nin: string): Promise<boolean> {
      return (await call("/b2b/customers/kyc", Customer, { method: "POST", body: { customerRef, nin } })).verified;
    },
    /** Naira per US dollar for buying (GET /onramprate, a bare number); passed straight through as `rate` for USDC. */
    async onrampRate(): Promise<number> {
      return cachedRate("/onramprate", async () => Number(await call("/onramprate", OnrampRate, { auth: false })));
    },
    /** Naira in: a bank account the person pays `amountNgn` into; Linq then sends USDC on Stellar to `walletAddress`. */
    async createOnramp(r: { customerRef: string; amountStableCoin: string; walletAddress: string; rate: number }): Promise<LinqOnramp> {
      return call("/b2b/onramp", Onramp, {
        method: "POST",
        body: { customerRef: r.customerRef, amountStableCoin: Number(r.amountStableCoin), currency: "NGN", walletAddress: r.walletAddress, rate: r.rate, coin: { stellar: true } },
      });
    },
    async onrampStatus(customerRef: string, orderId: string) {
      return call(`/b2b/onramp/status?customerRef=${encodeURIComponent(customerRef)}&orderId=${encodeURIComponent(orderId)}`, OnrampStatus);
    },
    /** Whether a Stellar G… account can receive USDC (needed for a refund address). */
    async trustsUsdc(address: string): Promise<boolean> {
      return (await call(`/b2b/stellar/trustline?address=${encodeURIComponent(address)}`, Trustline)).trustsUSDC;
    },
  };
}

export type LinqClient = ReturnType<typeof linqClient>;

// Linq answers its rate endpoints only once every few seconds ("Rate limit exceeded. Please wait before
// fetching rate again.", 429), and one order asks for the rate more than once. So a rate is reused for
// RATE_FRESH_MS, and on a 429 the last answer from the past RATE_STALE_MS stands in.
const RATE_FRESH_MS = 30_000;
const RATE_STALE_MS = 5 * 60_000;
const rates = new Map<string, { at: number; value: number }>();

export async function cachedRate(key: string, fetchRate: () => Promise<number>, now = () => Date.now()): Promise<number> {
  const hit = rates.get(key);
  if (hit && now() - hit.at < RATE_FRESH_MS) return hit.value;
  try {
    const value = await fetchRate();
    rates.set(key, { at: now(), value });
    return value;
  } catch (e) {
    if (isRateLimited(e) && hit && now() - hit.at < RATE_STALE_MS) return hit.value;
    throw e;
  }
}

/** The client from .env (LINQ_BASE_URL, LINQ_API_KEY). */
export function linqFromEnv(): LinqClient {
  const env = readEnv();
  if (!env.LINQ_BASE_URL || !env.LINQ_API_KEY) throw new LinqError("Set LINQ_BASE_URL and LINQ_API_KEY in .env to use Linq.", 500);
  return linqClient({ baseUrl: env.LINQ_BASE_URL, apiKey: env.LINQ_API_KEY });
}

/** A decimal amount from Linq (a JSON number or string) to integer units, refusing anything finer than `decimals`. */
export function usdcUnitsFromDecimal(v: number | string, decimals: number): bigint {
  const s = typeof v === "number" ? v.toFixed(decimals + 2) : v.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new LinqError(`Unexpected amount from Linq: ${String(v)}`, 502);
  const frac = (m[2] ?? "").replace(/0+$/, "");
  if (frac.length > decimals) throw new LinqError(`The naira service's amount ${String(v)} is finer than ${decimals} decimals.`, 502);
  return BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt((frac || "0").padEnd(decimals, "0"));
}

/**
 * A decimal amount from Linq (a JSON number or string) to integer units,
 * rounded up: what Bursr sends is never less than what Linq asked for. A JSON
 * number is read as the shortest decimal that is that number (what Linq
 * wrote), never through float arithmetic. Refuses anything but a plain
 * non-negative decimal.
 */
export function usdcUnitsCeil(v: number | string, decimals: number): bigint {
  return decimalUnits(v, decimals, "up");
}

/** A plain non-negative decimal from Linq (a JSON number read as the shortest decimal that is that number), as digits. */
function decimalDigits(v: number | string): { whole: string; frac: string } {
  const s = typeof v === "number" ? (Number.isFinite(v) ? String(v) : "") : v.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new LinqError(`Unexpected amount from Linq: ${String(v)}`, 502);
  return { whole: m[1], frac: m[2] ?? "" };
}

/** A decimal as an integer and its number of decimals: "1650.5" is 16505 and 1. */
function decimalParts(v: number | string): { units: bigint; scale: number } {
  const { whole, frac } = decimalDigits(v);
  return { units: BigInt(whole + frac), scale: frac.length };
}

/** A decimal to integer units: rounded up, rounded down, or refused if finer than `decimals` ("exact"). */
function decimalUnits(v: number | string, decimals: number, round: "up" | "down" | "exact"): bigint {
  const { whole, frac } = decimalDigits(v);
  const finer = /[1-9]/.test(frac.slice(decimals));
  if (finer && round === "exact") throw new LinqError(`The naira service's amount ${String(v)} is finer than ${decimals} decimals.`, 502);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.slice(0, decimals).padEnd(decimals, "0")) + (finer && round === "up" ? 1n : 0n);
}

/** Linq signs each webhook: `X-Linq-Signature: sha256=<hex HMAC-SHA256 of the raw body>` with the webhook secret. */
export function verifyLinqSignature(rawBody: string, header: string | null, secret: string): boolean {
  if (!header) return false;
  const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"));
  const got = Buffer.from(header);
  return got.length === expected.length && timingSafeEqual(got, expected);
}
