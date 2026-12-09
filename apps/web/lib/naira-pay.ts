import type { Payout, Rules } from "./domain";
import { readEnv } from "./env";
import { linqFromEnv } from "./linq";
import { formatUsd, USD_DECIMALS } from "./money";
import { isNairaPayout } from "./naira-payee";
import type { PayoutQuote } from "./quotes";
import { PRACTICE_KOBO_PER_USD } from "./ramp";
import { suiMainnetOn } from "./sui-network";

// Sui edition: pay fixed in naira (spec §4, option A). A person paid in naira
// to a bank has their regular pay set in naira ("₦80,000 every Friday",
// Payee.recurring.amountNgn, in kobo). Each payday the plan prices it in
// dollars at today's rate, rounded up to whole cents, and their standing order
// on the vault holds a dollar ceiling: the naira at the rate the owner signed
// at, plus 5%. If today's price is above that, the agent asks the owner first.
// Integers only: kobo (2 decimals), micro-dollars (6), USDC units (6).
// The rate is naira per US dollar of USDC (Linq: "1 USDC = 1 USDT = 1 USDSUI"),
// kept as kobo per dollar. It is for pricing and display only: the naira
// provider locks its own rate when it makes the order (lib/linq.ts).

/** The ceiling's headroom over the naira at the signing rate: 5% (spec §4). */
export const NAIRA_CEILING_PCT = 105n;
const CENT_MICROS = 10n ** BigInt(USD_DECIMALS - 2);

export class NairaRateError extends Error {
  constructor(message = "Bursr couldn't get today's naira rate. Try again in a moment.") {
    super(message);
    this.name = "NairaRateError";
  }
}

/** True for a payee whose regular pay is fixed in naira: the Sui edition (a Sui treasury) and a naira payout only. */
export function paysInNaira(rules: Pick<Rules, "treasury">, p: { payout: Pick<Payout, "token">; recurring?: { amountNgn?: string } | null }): boolean {
  return rules.treasury.chain === "sui" && isNairaPayout(p.payout) && Boolean(p.recurring?.amountNgn);
}

/** What `ngnKobo` costs in dollars at `koboPerUsd`, in micro-dollars, rounded UP to whole cents. */
export function nairaToUsdMicros(ngnKobo: bigint, koboPerUsd: bigint): bigint {
  if (koboPerUsd <= 0n) throw new NairaRateError();
  if (ngnKobo <= 0n) return 0n;
  // ceil(ngn / rate) in cents; a ceiling of a ceiling is the same ceiling, so this is micro-dollars rounded up to cents.
  const cents = (ngnKobo * 100n + koboPerUsd - 1n) / koboPerUsd;
  return cents * CENT_MICROS;
}

/**
 * The standing order's ceiling for naira pay, in USDC units: ceil(ngn / rateAtSigning × 1.05). Never below the price
 * at that rate (a tiny amount's 5% can be under a cent).
 */
export function nairaCeilingUnits(ngnKobo: bigint, koboPerUsd: bigint, usdcDecimals: number): bigint {
  if (koboPerUsd <= 0n) throw new NairaRateError();
  const scale = 10n ** BigInt(usdcDecimals);
  const num = ngnKobo * scale * NAIRA_CEILING_PCT;
  const den = koboPerUsd * 100n;
  const ceiling = (num + den - 1n) / den;
  const price = (nairaToUsdMicros(ngnKobo, koboPerUsd) * scale) / 10n ** BigInt(USD_DECIMALS);
  return ceiling > price ? ceiling : price;
}

/** A rate as the naira provider gives it (naira per dollar, a JSON number or string) in whole kobo per dollar, rounded down. */
export function koboPerUsdFrom(rate: number | string): bigint {
  const text = typeof rate === "number" ? (Number.isFinite(rate) ? String(rate) : "") : rate.trim();
  // A number in exponent form (tiny or huge) is never a real naira rate.
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) throw new NairaRateError(`The naira rate came back as "${String(rate)}", which isn't a rate.`);
  const kobo = BigInt(m[1]) * 100n + BigInt((m[2] ?? "").padEnd(2, "0").slice(0, 2) || "0");
  if (kobo <= 0n) throw new NairaRateError(`The naira rate came back as "${String(rate)}", which isn't a rate.`);
  return kobo;
}

/** "₦80,000", or "₦80,000.50" when there are kobo. For screens and the chat. */
export function formatNaira(kobo: bigint): string {
  const naira = (kobo / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const rest = kobo % 100n;
  return rest === 0n ? `₦${naira}` : `₦${naira}.${rest.toString().padStart(2, "0")}`;
}

/** "₦1,600 per $1". */
export const rateWords = (koboPerUsd: bigint) => `${formatNaira(koboPerUsd)} per $1`;

// A naira figure: digits with commas every three, or plain digits, at most 2 decimals, not followed by more digits,
// then optionally exactly "k" (thousand) or "m" (million), and no other letter glued on. "₦50kg" or "₦1e9" isn't read
// as an amount at all, so "₦50k" can never be read as ₦50.
const NUMBER = String.raw`(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?![\d.,]*\d)(?:([km])(?![a-z\d]))?(?![a-z])`;

/** The kobo of a NUMBER match (whole, decimals, k/m), in integers only. */
function koboOf(whole: string, frac: string | undefined, suffix: string | undefined): bigint {
  const kobo = BigInt(whole.replace(/,/g, "")) * 100n + BigInt((frac ?? "").padEnd(2, "0") || "0");
  const k = suffix?.toLowerCase();
  return kobo * (k === "k" ? 1_000n : k === "m" ? 1_000_000n : 1n);
}

/** A plain naira amount ("50,000", "50000.50", "50k", "1.5m"), as kobo. Null when it isn't one, or is zero. Never parsed as a float. */
export function parseNairaAmount(text: string): bigint | null {
  const m = new RegExp(`^\\s*(?:₦|NGN\\s?)?\\s*${NUMBER}\\s*(?:naira|ngn)?\\s*$`, "i").exec(text);
  if (!m) return null;
  const kobo = koboOf(m[1], m[2], m[3]);
  return kobo > 0n ? kobo : null;
}

const NAIRA_FIGURE = new RegExp(
  // ₦50,000 · N50,000 · NGN 50,000 · ₦50k · 50,000 naira · 50k naira · 50,000 NGN. A figure followed by a spaced
  // multiplier ("₦50 thousand", "₦50 k", "N50 million") isn't read at all: never as ₦50.
  String.raw`(?:₦\s?|\bN\s?(?=\d)|\bNGN\s?)${NUMBER}(?!\s+(?:k|m|bn|thousand|million|billion)\b)|(?<![\d.,₦])\b${NUMBER}\s?(?:naira|ngn)\b`,
  "gi",
);

/** Every naira figure in a message ("₦50,000", "N50,000", "NGN 50,000", "₦50k", "50,000 naira"), as kobo. Zero amounts are left out. */
export function nairaAmountsIn(text: string): bigint[] {
  const out: bigint[] = [];
  for (const m of text.matchAll(NAIRA_FIGURE)) {
    const kobo = m[1] !== undefined ? koboOf(m[1], m[2], m[3]) : koboOf(m[4], m[5], m[6]);
    if (kobo > 0n) out.push(kobo);
  }
  return out;
}

/**
 * True when the owner's words mark this dollar figure as dollars: "$50", "$ 50", "50 dollars", "50 USD". In a message
 * about naira ("50 thousand naira"), a bare figure is never read as dollars.
 */
export function ownerMarkedDollars(text: string, amount: string): boolean {
  const said = text.replace(/(\d),(\d)/g, "$1$2");
  const want = Number(amount.replace(/,/g, ""));
  const marked = /\$\s?(\d+(?:\.\d+)?)(?![\d.]*\d)(?![a-z])|(\d+(?:\.\d+)?)\s?(?:dollars?|usd)\b/gi;
  return [...said.matchAll(marked)].some((m) => Number(m[1] ?? m[2]) === want);
}

/** The lowest rate Bursr accepts at all, kobo per $1: ₦500 per $1. A rate below it is a wrong answer, not a market. */
export const NAIRA_RATE_MIN = 50_000n;

/** The highest rate Bursr accepts, kobo per $1: NAIRA_RATE_MAX_PER_USD naira (default ₦5,000), raised in .env if the naira really falls that far. */
export function nairaRateMax(): bigint {
  return BigInt(readEnv().NAIRA_RATE_MAX_PER_USD) * 100n;
}

/** Refuses a rate outside the sane band (₦500 to NAIRA_RATE_MAX_PER_USD per $1): nothing is priced or signed at it. */
export function checkNairaRate(koboPerUsd: bigint): void {
  if (koboPerUsd < NAIRA_RATE_MIN || koboPerUsd > nairaRateMax()) {
    throw new NairaRateError(`Today's naira rate came back as ${formatNaira(koboPerUsd)} per $1, which can't be right. Bursr waits for a proper rate before paying in naira.`);
  }
}

/** How long the last good rate is compared against: a real move outlasts it, a glitch doesn't. */
export const RATE_MEMORY_MS = 7 * 24 * 60 * 60 * 1000;
const LAST_RATE_KEY = "naira_rate_last";

/** Where the last good rate is kept (a Setting row, per business): the subset of the database it needs. */
export interface RateStore {
  setting: {
    findUnique(a: { where: { key: string } }): Promise<{ value: string } | null>;
    upsert(a: { where: { key: string }; create: { key: string; value: string }; update: { value: string } }): Promise<unknown>;
  };
}

/**
 * A fetched rate against the last good one Bursr fetched (kept with its date): refused if it is below half or above
 * double that, while that one is under 7 days old. A rate that passes becomes the last good one. A genuine large move
 * persists, so once the last good rate is a week old the new level is accepted (inside the absolute band); a one-off
 * wrong answer doesn't last that long.
 */
export async function checkAgainstLastRate(db: RateStore, koboPerUsd: bigint, now = new Date()): Promise<void> {
  checkNairaRate(koboPerUsd);
  const row = await db.setting.findUnique({ where: { key: LAST_RATE_KEY } });
  const last = row ? (JSON.parse(row.value) as { koboPerUsd: string; at: string }) : null;
  if (last && now.getTime() - Date.parse(last.at) < RATE_MEMORY_MS) {
    const before = BigInt(last.koboPerUsd);
    if (koboPerUsd * 2n < before || koboPerUsd > before * 2n) {
      const on = new Date(last.at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
      throw new NairaRateError(
        `Today's naira rate (${formatNaira(koboPerUsd)} per $1) is too far from ${formatNaira(before)} per $1 on ${on}, so Bursr waits before paying or setting limits at it. If the naira really moved that much, it's accepted once a week has passed.`,
      );
    }
  }
  const value = JSON.stringify({ koboPerUsd: koboPerUsd.toString(), at: now.toISOString() });
  await db.setting.upsert({ where: { key: LAST_RATE_KEY }, create: { key: LAST_RATE_KEY, value }, update: { value } });
}

/** The message with its naira figures taken out, so a naira figure is never read as dollars. */
export function withoutNairaAmounts(text: string): string {
  return text.replace(NAIRA_FIGURE, " ");
}

/** True when the message mentions naira at all (₦, NGN, "naira", or N right before a number). */
export function mentionsNaira(text: string): boolean {
  return /naira|₦|\bngn\b|\bn\s?\d/i.test(text);
}

/** The owner's card when today's price is above the signed ceiling: "₦80,000 now costs $53.00, up from $50.00. Pay it?" */
export function nairaRateCardText(ngnKobo: bigint, nowUsdMicros: bigint, thenUsdMicros: bigint): string {
  return `${formatNaira(ngnKobo)} now costs ${formatUsd(nowUsdMicros)}, up from ${formatUsd(thenUsdMicros)}. Pay it?`;
}

/** The plan item's price for naira pay (PlanItem.quote): no exchange quote, the naira at today's rate. */
export function nairaQuote(ngnKobo: bigint, koboPerUsd: bigint, usdcDecimals: number, at = new Date()): PayoutQuote {
  const units = (nairaToUsdMicros(ngnKobo, koboPerUsd) * 10n ** BigInt(usdcDecimals)) / 10n ** BigInt(USD_DECIMALS);
  return {
    amountIn: units.toString(),
    minAmountIn: units.toString(),
    amountOut: ngnKobo.toString(),
    withdrawFee: "0",
    timeEstimateSec: 60,
    at: at.toISOString(),
    rate: koboPerUsd.toString(),
    ngnKobo: ngnKobo.toString(),
  };
}

/**
 * Today's naira rate for the Sui edition, in kobo per dollar. Linq's (GET /b2b/rate, cached: lib/linq.ts) only with
 * real money: LINQ_MODE=live on Sui mainnet, checked against the sane band and, given `db`, the last good rate
 * (checkAgainstLastRate). Anywhere else, the practice rate (lib/ramp.ts).
 */
export async function suiNairaRate(db?: RateStore, now = new Date()): Promise<bigint> {
  const env = readEnv();
  const linq = env.BURSAR_MODE === "live" && env.BURSR_CHAIN === "sui" && suiMainnetOn(env) && env.LINQ_MODE === "live";
  if (!linq) return PRACTICE_KOBO_PER_USD;
  let koboPerUsd: bigint;
  try {
    koboPerUsd = koboPerUsdFrom(await linqFromEnv().rate());
  } catch (e) {
    if (e instanceof NairaRateError) throw e;
    throw new NairaRateError();
  }
  // A rate outside the sane band, or far from the last good one this week, is refused here: callers wait.
  if (db) await checkAgainstLastRate(db, koboPerUsd, now);
  else checkNairaRate(koboPerUsd);
  return koboPerUsd;
}

/**
 * Checks a person's regular pay against how they're paid, both ways round:
 * - pay set in naira is for someone paid in naira, in the Sui edition only;
 * - in the Sui edition, someone paid in naira has their regular pay set in naira.
 * (Older records of people paid in naira with dollar pay keep working: this is asked when pay is set, not on read.)
 */
export function nairaPayProblem(rules: Pick<Rules, "treasury">, payout: Pick<Payout, "token">, recurring: { amountNgn?: string } | null | undefined): string | null {
  const naira = isNairaPayout(payout);
  if (recurring?.amountNgn !== undefined) {
    if (rules.treasury.chain !== "sui") return "Pay set in naira is part of Bursr on Sui. Set their pay in dollars.";
    if (!naira) return "Only people paid in naira to a bank have their pay set in naira. Set their pay in dollars.";
    return null;
  }
  if (recurring && naira && rules.treasury.chain === "sui") return "Set their pay in naira, like 80,000. The agent works out the dollars each payday.";
  return null;
}
