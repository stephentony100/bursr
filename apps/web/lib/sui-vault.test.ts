import { afterEach, describe, expect, it, vi } from "vitest";
import type { Policy } from "@near-intents-agent-api/sdk";
import { suiUsdcToken } from "./sui-network";
import {
  SUI_VAULT_MAX_BALANCE,
  SUI_VAULT_ERRORS,
  suiPaymentKey,
  suiPersonKey,
  suiAbortCode,
  refusalForSuiVaultError,
  suiTzShifted,
  suiLocalDay,
  suiWeekIndex,
  suiMonthIndex,
  suiPeriodFor,
  suiPeriodIndex,
  suiVaultLimits,
} from "./sui-vault";
import { addDays, localDay, payPeriodOf } from "./schedule";

const UTC = 840;
const LAGOS = 900;

describe("period maths matches periods_tests.move", () => {
  it("weeks start on Monday", () => {
    expect(suiWeekIndex(4)).toBe(1); // Mon 5 Jan 1970
    expect(suiWeekIndex(20766)).toBe(2967); // Mon 9 Nov 2026
    expect(suiWeekIndex(20772)).toBe(2967); // Sun 15 Nov 2026
    expect(suiWeekIndex(20773)).toBe(2968); // Mon 16 Nov 2026
  });

  it("months follow the calendar", () => {
    expect(suiMonthIndex(20770)).toBe(24322); // 13 Nov 2026
    expect(suiMonthIndex(20818)).toBe(24323); // 31 Dec 2026
    expect(suiMonthIndex(20819)).toBe(24324); // 1 Jan 2027
    expect(suiMonthIndex(21243)).toBe(24337); // 29 Feb 2028 (leap year)
    expect(suiMonthIndex(21244)).toBe(24338); // 1 Mar 2028
  });

  it("the business time zone decides the day (Lagos boundary)", () => {
    // 23:30 UTC on Sun 15 Nov 2026 is already Mon 16 Nov in Lagos.
    expect(suiLocalDay(1794785400000, UTC)).toBe(20772);
    expect(suiLocalDay(1794785400000, LAGOS)).toBe(20773);
    expect(suiPeriodFor("week", 1794785400000, UTC)).toBe(2967);
    expect(suiPeriodFor("week", 1794785400000, LAGOS)).toBe(2968);
    // 23:30 UTC on 31 Dec 2026 is January in Lagos.
    expect(suiPeriodFor("month", 1798759800000, UTC)).toBe(24323);
    expect(suiPeriodFor("month", 1798759800000, LAGOS)).toBe(24324);
  });
});

describe("suiPeriodIndex: Bursr's pay periods as the wallet counts them", () => {
  it("a week's Monday gives the vault's week index (periods_tests.move)", () => {
    expect(suiPeriodIndex("week", "1970-01-05")).toBe(1);
    expect(suiPeriodIndex("week", "2026-11-09")).toBe(2967);
    expect(suiPeriodIndex("week", "2026-11-16")).toBe(2968);
  });

  it("a month gives year * 12 + month - 1 (periods_tests.move)", () => {
    expect(suiPeriodIndex("month", "2026-11")).toBe(24322);
    expect(suiPeriodIndex("month", "2026-12")).toBe(24323);
    expect(suiPeriodIndex("month", "2027-01")).toBe(24324);
    expect(suiPeriodIndex("month", "2028-02")).toBe(24337);
    expect(suiPeriodIndex("month", "2028-03")).toBe(24338);
  });

  it("refuses a period of the wrong kind or shape (never guesses)", () => {
    expect(() => suiPeriodIndex("week", "2026-11")).toThrow();
    expect(() => suiPeriodIndex("month", "2026-11-16")).toThrow();
    expect(() => suiPeriodIndex("week", "2026-11-17")).toThrow(/Monday/); // a Tuesday
    expect(() => suiPeriodIndex("month", "2026-13")).toThrow();
    expect(() => suiPeriodIndex("week", "2026-02-30")).toThrow();
    expect(() => suiPeriodIndex("week", "")).toThrow();
  });

  it("agrees with suiPeriodFor at the Lagos boundaries (the vault's own clock)", () => {
    const weekMs = 1794785400000; // 23:30 UTC Sun 15 Nov 2026 = Mon 16 Nov in Lagos
    const monthMs = 1798759800000; // 23:30 UTC 31 Dec 2026 = 1 Jan 2027 in Lagos
    const weekly = { amountUsd: "1", every: "week" as const };
    const rules = { paydayWeekday: 5, monthlyPayday: 0 };
    for (const [tz, shifted] of [["UTC", UTC], ["Africa/Lagos", LAGOS]] as const) {
      const wd = localDay(new Date(weekMs), tz);
      expect(suiPeriodIndex("week", payPeriodOf(weekly, rules, wd))).toBe(suiPeriodFor("week", weekMs, shifted));
      const md = localDay(new Date(monthMs), tz);
      expect(suiPeriodIndex("month", md.slice(0, 7))).toBe(suiPeriodFor("month", monthMs, shifted));
    }
  });

  it("a monthly pay moved back from a weekend is for next month: the vault's current + 1", () => {
    // Monthly payday the 1st; Sat 1 Aug 2026 is paid on Fri 31 Jul.
    const monthly = { amountUsd: "1", every: "month" as const };
    const period = payPeriodOf(monthly, { paydayWeekday: 5, monthlyPayday: 1 }, "2026-07-31");
    expect(period).toBe("2026-08");
    const paidAt = Date.parse("2026-07-31T09:00:00Z"); // 10:00 in Lagos, on Friday the 31st
    const current = suiPeriodFor("month", paidAt, LAGOS);
    expect(current).toBe(2026 * 12 + 6); // July
    expect(suiPeriodIndex("month", period)).toBe(current + 1);
  });

  it("every day for three years: payPeriodOf's week is the vault's week of that day", () => {
    const weekly = { amountUsd: "1", every: "week" as const };
    const rules = { paydayWeekday: 5, monthlyPayday: 0 };
    let d = "2026-01-01";
    for (let n = 0; n < 3 * 366; n++, d = addDays(d, 1)) {
      const day = Date.parse(`${d}T00:00:00Z`) / 86_400_000;
      expect(suiPeriodIndex("week", payPeriodOf(weekly, rules, d))).toBe(suiWeekIndex(day));
      expect(suiPeriodIndex("month", d.slice(0, 7))).toBe(suiMonthIndex(day));
    }
  });
});

/** Stubs Intl.DateTimeFormat so suiTzShifted sees a fixed UTC offset (in minutes), even beyond any real IANA zone. */
function stubIntlOffset(offsetMinutes: number) {
  class FakeDateTimeFormat {
    formatToParts(date: Date) {
      const shifted = new Date(date.getTime() + offsetMinutes * 60_000);
      const two = (n: number) => String(n).padStart(2, "0");
      return [
        { type: "year", value: String(shifted.getUTCFullYear()) },
        { type: "month", value: two(shifted.getUTCMonth() + 1) },
        { type: "day", value: two(shifted.getUTCDate()) },
        { type: "hour", value: two(shifted.getUTCHours()) },
        { type: "minute", value: two(shifted.getUTCMinutes()) },
        { type: "second", value: two(shifted.getUTCSeconds()) },
      ];
    }
  }
  vi.stubGlobal("Intl", { ...Intl, DateTimeFormat: FakeDateTimeFormat });
}

describe("suiTzShifted", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is 900 for Africa/Lagos", () => {
    expect(suiTzShifted("Africa/Lagos", new Date("2026-11-15T23:30:00Z"))).toBe(900);
  });

  it("is 840 for UTC", () => {
    expect(suiTzShifted("UTC", new Date("2026-11-15T23:30:00Z"))).toBe(840);
  });

  it("clamps an offset beyond any real IANA zone to 0..1680", () => {
    // No real time zone goes past UTC+-14:00, so this clamp only bites with an
    // offset Intl itself could never report; stub it to hit the clamp directly.
    stubIntlOffset(20 * 60); // +20:00
    expect(suiTzShifted("Fake/Extreme", new Date("2026-11-15T00:00:00Z"))).toBe(1680);
    stubIntlOffset(-20 * 60); // -20:00
    expect(suiTzShifted("Fake/Extreme", new Date("2026-11-15T00:00:00Z"))).toBe(0);
  });
});

describe("suiAbortCode", () => {
  it("parses the MoveAbort(MoveLocation ...) shape", () => {
    const msg =
      'MoveAbort(MoveLocation { module: ModuleId { address: 8b611f99ae93f7dc0c65d818aaa6a621b010f5857ad8fd05b8faa3503266a62, name: Identifier("vault") }, function: 12, instruction: 34, function_name: Some("pay") }, 14)';
    expect(suiAbortCode(msg)).toEqual({ code: 14, module: "vault" });
  });

  it("parses the 'aborted within function' shape", () => {
    const msg =
      "MoveAbort error in the transaction: aborted within function '0x8b611f99ae93f7dc0c65d818aaa6a621b010f5857ad8fd05b8faa3503266a62::vault::pay_order' at offset 10 with code 14";
    expect(suiAbortCode(msg)).toEqual({ code: 14, module: "vault" });
  });

  it("parses the periods module", () => {
    const msg =
      "aborted within function '0x8b611f99ae93f7dc0c65d818aaa6a621b010f5857ad8fd05b8faa3503266a62::periods::check_tz' at offset 2 with code 100";
    expect(suiAbortCode(msg)).toEqual({ code: 100, module: "periods" });
  });

  it("handles an Error object", () => {
    const err = new Error(
      'MoveAbort(MoveLocation { module: ModuleId { address: 8b61, name: Identifier("vault") }, function: 1 }, 9)',
    );
    expect(suiAbortCode(err)).toEqual({ code: 9, module: "vault" });
  });

  it("returns null for anything else", () => {
    expect(suiAbortCode("insufficient gas")).toBeNull();
    expect(suiAbortCode(new Error("network timeout"))).toBeNull();
    expect(suiAbortCode(null)).toBeNull();
    expect(suiAbortCode(42)).toBeNull();
  });
});

describe("refusalForSuiVaultError", () => {
  it("gives plain English for the documented codes", () => {
    expect(refusalForSuiVaultError(SUI_VAULT_ERRORS.EFrozen)).toEqual({ reason: "Payments are paused.", retry: false });
    expect(refusalForSuiVaultError(SUI_VAULT_ERRORS.EOverPaymentCap)).toEqual({
      reason: "That's more than your largest single payment.",
      retry: false,
    });
    expect(refusalForSuiVaultError(SUI_VAULT_ERRORS.EOverWeeklyCap)).toEqual({
      reason: "That would go over your weekly limit.",
      retry: false,
    });
    expect(refusalForSuiVaultError(SUI_VAULT_ERRORS.ELowBalance)).toEqual({
      reason: "Not enough money in your Bursr wallet.",
      retry: true,
    });
    expect(refusalForSuiVaultError(SUI_VAULT_ERRORS.EPeriodPaid)).toEqual({
      reason: "Already paid for that week or month.",
      retry: false,
    });
    expect(refusalForSuiVaultError(SUI_VAULT_ERRORS.EPeriodTooFar)).toEqual({ reason: "That's too far ahead.", retry: false });
    expect(refusalForSuiVaultError(SUI_VAULT_ERRORS.EPeriodPast)).toEqual({
      reason: "That week or month has passed: pay it yourself from the chat.",
      retry: false,
    });
  });

  it("retry is true only for 9 (low balance)", () => {
    for (const code of Object.values(SUI_VAULT_ERRORS)) {
      const { retry } = refusalForSuiVaultError(code);
      expect(retry).toBe(code === SUI_VAULT_ERRORS.ELowBalance);
    }
  });

  it("gives a plain sentence for every other documented code, and for unknown codes", () => {
    for (const code of Object.values(SUI_VAULT_ERRORS)) {
      const { reason } = refusalForSuiVaultError(code);
      expect(typeof reason).toBe("string");
      expect(reason.length).toBeGreaterThan(0);
    }
    expect(refusalForSuiVaultError(999).reason.length).toBeGreaterThan(0);
    expect(refusalForSuiVaultError(999).retry).toBe(false);
  });
});

describe("payment keys", () => {
  it("suiPaymentKey is deterministic and 32 bytes", () => {
    const a = suiPaymentKey("bursr-payment-1");
    const b = suiPaymentKey("bursr-payment-1");
    const c = suiPaymentKey("bursr-payment-2");
    expect(a).toEqual(b);
    expect(a.length).toBe(32);
    expect(a).not.toEqual(c);
  });

  it("suiPersonKey is the UTF-8 bytes of the payee id", () => {
    const key = suiPersonKey("payee-1");
    expect(key).toEqual(new TextEncoder().encode("payee-1"));
  });
});

describe("suiVaultLimits", () => {
  const token = suiUsdcToken(); // native Sui USDC, the vault's own treasury token
  const policy = {
    frozen: false,
    actions: ["transfer"],
    confidential: false,
    owner_approval: false,
    assets: "any",
    limits: {
      per_transaction: { [token.assetId]: "50000000" },
    },
    max_actions_per_hour: null,
    destinations: { mode: "any", list: [] },
    budget: { daily_usd: null, weekly_usd: "250.00", monthly_usd: null },
    timelock_ms: 0,
  } as unknown as Policy;

  it("round-trips the USD caps into 6-decimal units, keyed by the native Sui USDC token", () => {
    expect(suiVaultLimits(policy)).toEqual({ perPaymentCap: 50_000_000n, weeklyCap: 250_000_000n });
    expect(suiVaultLimits(policy, token)).toEqual({ perPaymentCap: 50_000_000n, weeklyCap: 250_000_000n });
  });

  it("throws a plain error when the policy has no per-payment cap for the given token", () => {
    const bad = { ...policy, limits: { per_transaction: {} } } as unknown as Policy;
    expect(() => suiVaultLimits(bad)).toThrow();
  });

  it("throws a plain error when the policy has no weekly limit", () => {
    const bad = { ...policy, budget: { ...policy.budget, weekly_usd: null } } as unknown as Policy;
    expect(() => suiVaultLimits(bad)).toThrow();
  });
});

describe("SUI_VAULT_MAX_BALANCE", () => {
  it("is 500 USDC at 6 decimals", () => {
    expect(SUI_VAULT_MAX_BALANCE).toBe(500_000_000n);
  });
});
