import { createHash } from "node:crypto";
import type { Policy } from "@near-intents-agent-api/sdk";
import type { PayoutToken } from "./domain";
import { parseUnits } from "./money";
import { suiUsdcToken } from "./sui-network";

// The pure half of the Sui edition: payment keys, parsing the vault's abort
// codes, plain-English refusals, and the pay-period maths, worked out exactly
// as contracts/bursr-sui-vault/sources/periods.move and vault.move do it. No
// network here. Mirrors lib/stellar-vault.ts in shape; see that file's
// `refusalForVaultError`, `paymentKey` and `vaultLimits`.
// Contract: contracts/bursr-sui-vault (error numbers are its interface, README "Error codes").

/** The vault's `DEFAULT_MAX_BALANCE`: 500 USDC at USDC's 6 Sui decimals. */
export const SUI_VAULT_MAX_BALANCE = 500_000_000n;

/** The contract's error numbers (vault.move 1..20, periods.move 100..101). Never renumbered. */
export const SUI_VAULT_ERRORS: Record<string, number> = {
  ENotOwner: 1,
  ENotAgent: 2,
  EFrozen: 3,
  EBadAmount: 4,
  EAlreadyPaid: 5,
  ENotPayee: 6,
  EOverPaymentCap: 7,
  EOverWeeklyCap: 8,
  ELowBalance: 9,
  EBadLimits: 10,
  EOverMaxBalance: 11,
  ENoOrder: 12,
  EOverOrder: 13,
  EPeriodPaid: 14,
  EPeriodTooFar: 15,
  ELastOwner: 16,
  EBadKind: 17,
  EAgentIsOwner: 18,
  EWrongVersion: 19,
  EPeriodPast: 20,
  "periods::EBadTimeZone": 100,
  "periods::EBadKind": 101,
};

/** The vault's no-double-pay key for one Bursr payment step: sha256 of Bursr's idempotency key. */
export function suiPaymentKey(idempotencyKey: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(idempotencyKey, "utf8").digest());
}

/** The standing order's person key: the UTF-8 bytes of Bursr's payee id. */
export function suiPersonKey(payeeId: string): Uint8Array {
  return new TextEncoder().encode(payeeId);
}

/** Which module an abort code came from. */
export type SuiAbortModule = "vault" | "periods";

const MODULE_NAMES = new Set<string>(["vault", "periods"]);

function suiErrorMessage(err: unknown): string | null {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return null;
}

/**
 * Pulls the vault's error number and module out of a Sui CLI or SDK abort
 * message, in either shape seen in Milestone 2:
 *   - `MoveAbort(MoveLocation { module: ModuleId { address: …, name: Identifier("vault") }, … }, 14)`
 *   - `… aborted within function '0x…::vault::pay_order' … with code 14`
 * Also unwraps an Error object. Anything else (unrelated errors) is null.
 */
export function suiAbortCode(err: unknown): { code: number; module: SuiAbortModule } | null {
  const msg = suiErrorMessage(err);
  if (msg === null) return null;

  const fn = /aborted within function ['"]?0x[0-9a-fA-F]+::(vault|periods)::\w+['"]?[\s\S]*?with code (\d+)/.exec(msg);
  if (fn && MODULE_NAMES.has(fn[1])) {
    return { code: Number(fn[2]), module: fn[1] as SuiAbortModule };
  }

  const moduleMatch = /Identifier\("(vault|periods)"\)/.exec(msg);
  if (moduleMatch) {
    const tail = /,\s*(\d+)\)\s*$/.exec(msg.trim());
    if (tail) return { code: Number(tail[1]), module: moduleMatch[1] as SuiAbortModule };
  }

  return null;
}

export interface SuiRefusal {
  reason: string;
  retry: boolean;
}

/** Plain words for a refusal from the vault, by its error number (README "Error codes"). */
export function refusalForSuiVaultError(code: number): SuiRefusal {
  switch (code) {
    case SUI_VAULT_ERRORS.EFrozen:
      return { reason: "Payments are paused.", retry: false };
    case SUI_VAULT_ERRORS.EOverPaymentCap:
      return { reason: "That's more than your largest single payment.", retry: false };
    case SUI_VAULT_ERRORS.EOverWeeklyCap:
      return { reason: "That would go over your weekly limit.", retry: false };
    case SUI_VAULT_ERRORS.ELowBalance:
      return { reason: "Not enough money in your Bursr wallet.", retry: true };
    case SUI_VAULT_ERRORS.EPeriodPaid:
      return { reason: "Already paid for that week or month.", retry: false };
    case SUI_VAULT_ERRORS.EPeriodTooFar:
      return { reason: "That's too far ahead.", retry: false };
    case SUI_VAULT_ERRORS.EPeriodPast:
      return { reason: "That week or month has passed: pay it yourself from the chat.", retry: false };
    case SUI_VAULT_ERRORS.ENotOwner:
      return { reason: "Only an owner can do that.", retry: false };
    case SUI_VAULT_ERRORS.ENotAgent:
      return { reason: "Only Bursr's agent can make that payment.", retry: false };
    case SUI_VAULT_ERRORS.EBadAmount:
      return { reason: "The amount must be more than zero.", retry: false };
    case SUI_VAULT_ERRORS.EAlreadyPaid:
      return { reason: "That payment was already made.", retry: false };
    case SUI_VAULT_ERRORS.ENotPayee:
      return { reason: "That address isn't on your approved list.", retry: false };
    case SUI_VAULT_ERRORS.EBadLimits:
      return { reason: "Those limits aren't valid.", retry: false };
    case SUI_VAULT_ERRORS.EOverMaxBalance:
      return { reason: "That would go over your wallet's balance limit.", retry: false };
    case SUI_VAULT_ERRORS.ENoOrder:
      return { reason: "There's no standing order for that person.", retry: false };
    case SUI_VAULT_ERRORS.EOverOrder:
      return { reason: "That's more than this person's standing amount.", retry: false };
    case SUI_VAULT_ERRORS.ELastOwner:
      return { reason: "You can't remove the last owner.", retry: false };
    case SUI_VAULT_ERRORS.EBadKind:
    case SUI_VAULT_ERRORS["periods::EBadKind"]:
      return { reason: "A standing order must be weekly or monthly.", retry: false };
    case SUI_VAULT_ERRORS.EAgentIsOwner:
      return { reason: "The agent can't also be an owner.", retry: false };
    case SUI_VAULT_ERRORS.EWrongVersion:
      return { reason: "Your vault needs to be updated to the latest rules.", retry: false };
    case SUI_VAULT_ERRORS["periods::EBadTimeZone"]:
      return { reason: "That time zone isn't valid.", retry: false };
    default:
      return { reason: "Bursr can't make this payment.", retry: false };
  }
}

// --- pay-period maths, exactly as contracts/bursr-sui-vault/sources/periods.move ---

const DAY_MS = 86_400_000;
/** Time zones are stored shifted by this many minutes: 0 = UTC-14:00, 840 = UTC, 900 = UTC+01:00, 1680 = UTC+14:00. */
const TZ_SHIFT_MIN = 840;

/** `840 + offset minutes` of `timeZone` at `at` (via Intl), clamped to the contract's 0..1680 range. */
export function suiTzShifted(timeZone: string, at: Date): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts: Record<string, string> = {};
  for (const part of dtf.formatToParts(at)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  const offsetMin = Math.round((asUtc - at.getTime()) / 60_000);
  const shifted = TZ_SHIFT_MIN + offsetMin;
  return Math.min(2 * TZ_SHIFT_MIN, Math.max(0, shifted));
}

/** Days since 1970-01-01 in the business's time zone (`periods::local_day`). */
export function suiLocalDay(ms: number, tzShifted: number): number {
  return Math.floor((ms + tzShifted * 60_000 - TZ_SHIFT_MIN * 60_000) / DAY_MS);
}

/** Monday-to-Sunday weeks counted from the week of 1970-01-01 (`periods::week_index`). */
export function suiWeekIndex(day: number): number {
  return Math.floor((day + 3) / 7);
}

/** `year * 12 + (month - 1)` for a day number, Gregorian (`periods::month_index`). */
export function suiMonthIndex(day: number): number {
  const z = day + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor((doe - Math.floor(doe / 1_460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const m = mp < 10 ? mp + 3 : mp - 9;
  let y = yoe + era * 400;
  if (m <= 2) y += 1;
  return y * 12 + (m - 1);
}

/** The period (week or month index) a moment falls in (`periods::period_of`). */
export function suiPeriodFor(every: "week" | "month", ms: number, tzShifted: number): number {
  const day = suiLocalDay(ms, tzShifted);
  return every === "week" ? suiWeekIndex(day) : suiMonthIndex(day);
}

/**
 * The vault's period index for one of Bursr's saved pay periods
 * (PlanItem.payPeriod, lib/schedule.ts payPeriodOf): a week is "YYYY-MM-DD" of
 * its Monday and gives `week_index` of that day; a month is "YYYY-MM" and gives
 * `year * 12 + month - 1`. Both count the business's local calendar, as the
 * vault does. Anything else throws: a payment never guesses its period.
 */
export function suiPeriodIndex(every: "week" | "month", payPeriod: string): number {
  if (every === "week") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(payPeriod);
    const ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
    if (!m || Number.isNaN(ms) || ms < 0 || new Date(ms).toISOString().slice(0, 10) !== payPeriod) {
      throw new Error(`"${payPeriod}" isn't a week (the date of its Monday).`);
    }
    if (new Date(ms).getUTCDay() !== 1) throw new Error(`${payPeriod} isn't a Monday, so it can't name a week.`);
    return suiWeekIndex(ms / DAY_MS);
  }
  const m = /^(\d{4})-(\d{2})$/.exec(payPeriod);
  const year = m ? Number(m[1]) : NaN;
  const month = m ? Number(m[2]) : NaN;
  if (!m || year < 1970 || month < 1 || month > 12) throw new Error(`"${payPeriod}" isn't a month (YYYY-MM).`);
  return year * 12 + (month - 1);
}

// --- mapping the signed policy's limits to the vault's arguments ---

export interface SuiVaultLimits {
  perPaymentCap: bigint;
  weeklyCap: bigint;
}

/** What the vault's `per_payment_cap`/`weekly_cap` should be for this policy. Both are the token's smallest units (6 decimals for native Sui USDC), the same units the policy's USD caps already use. */
export function suiVaultLimits(policy: Policy, token: PayoutToken = suiUsdcToken()): SuiVaultLimits {
  const per = policy.limits.per_transaction?.[token.assetId];
  if (per === undefined) throw new Error("Your rules have no single-payment limit for USDC on Sui.");
  const weekly = policy.budget.weekly_usd;
  if (weekly === null) throw new Error("Your rules have no weekly limit.");
  return { perPaymentCap: BigInt(per), weeklyCap: parseUnits(weekly, token.decimals) };
}
