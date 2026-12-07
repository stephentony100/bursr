import { z } from "zod";

// Core business records. Amounts are integer strings; USD amounts use 6
// decimals (micro-dollars, see lib/money.ts).

const IntStr = z.string().regex(/^\d+$/, "integer amount in smallest units");

export const PayoutTokenSchema = z.object({
  assetId: z.string().min(1), // from /v0/tokens, never typed by hand
  symbol: z.enum(["USDC", "USDT", "NGN"]), // stablecoins (caps are set in USD), or NGN: naira to a Nigerian bank (lib/naira-payee.ts)
  chain: z.string().min(1), // 1Click / Agent API blockchain id, e.g. near, tron, base
  decimals: z.number().int().min(0).max(24),
});
export type PayoutToken = z.infer<typeof PayoutTokenSchema>;

export const RulesSchema = z
  .object({
    weeklyCapUsd: IntStr,
    perPaymentCapUsd: IntStr,
    approvalThresholdUsd: IntStr,
    /** What the agent holds and pays from. */
    treasury: PayoutTokenSchema,
    /** Tokens payees may be paid in. */
    payoutTokens: z.array(PayoutTokenSchema).min(1),
    paydayWeekday: z.number().int().min(0).max(6), // 0 = Sunday
    /** The business monthly payday: a date 1–31 (a date the month lacks → its last day), or 0 = the last working day. */
    monthlyPayday: z.number().int().min(0).max(31).default(0),
    timeZone: z.string().min(1),
    frozen: z.boolean(),
    /** The agent pays routine payments on its own; only exceptions wait for the owner. */
    autopilot: z.boolean().default(true),
    /** Invoices: "due" = the day before their due date; "asap" = as soon as they pass every check. */
    invoiceTiming: z.enum(["due", "asap"]).default("due"),
    /** Bursr's own fee per plan, paid like any payee to an address on the signed list. null = no fee. */
    fee: z
      .object({ bps: z.number().int().min(1).max(500), payout: z.lazy(() => PayoutSchema) })
      .nullable()
      .default(null),
  })
  .refine((r) => BigInt(r.perPaymentCapUsd) <= BigInt(r.weeklyCapUsd), {
    message: "Your largest single payment can't be more than your weekly limit.",
    path: ["perPaymentCapUsd"],
  })
  .refine((r) => BigInt(r.approvalThresholdUsd) <= BigInt(r.perPaymentCapUsd), {
    message: "\"Ask me first above\" can't be more than your largest single payment.",
    path: ["approvalThresholdUsd"],
  });
export type Rules = z.infer<typeof RulesSchema>;

export const PayeeCategory = z.enum(["supplier", "staff", "software"]);

export const PayoutSchema = z.object({
  token: PayoutTokenSchema,
  address: z.string().min(1),
  memo: z.string().nullable(),
});
export type Payout = z.infer<typeof PayoutSchema>;

export const PriceItemSchema = z.object({
  item: z.string().min(1),
  unitPriceUsd: IntStr,
  toleranceBps: z.number().int().min(0).max(10_000),
});
export type PriceItem = z.infer<typeof PriceItemSchema>;

export const PayeeSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  category: PayeeCategory,
  payout: PayoutSchema,
  prices: z.array(PriceItemSchema),
  recurring: z.preprocess(
    // Records from before "every 2 weeks" was removed read as weekly.
    (v) => (v && typeof v === "object" && (v as { every?: unknown }).every === "two_weeks" ? { ...(v as object), every: "week" } : v),
    z
      .object({
        /** Dollars (micro-dollars). For pay fixed in naira (amountNgn), only an estimate at the rate when it was set: each payday is priced at that day's rate. */
        amountUsd: IntStr,
        /**
         * Sui edition: pay fixed in naira, in kobo (lib/naira-pay.ts), for people paid in naira to a bank only.
         * Unset on everyone else, and on older records of people paid in naira (they keep their dollar pay).
         */
        amountNgn: IntStr.optional(),
        every: z.enum(["week", "month"]),
        /** Their own payday instead of the business's: week = weekday 0–6 (0 = Sunday); month = date 1–31, or 0 = the last working day. Unset = the business payday. */
        day: z.number().int().min(0).max(31).optional(),
      })
      .refine((r) => r.every !== "week" || r.day === undefined || r.day <= 6, { message: "Pick a day of the week.", path: ["day"] })
      .refine((r) => r.amountNgn === undefined || BigInt(r.amountNgn) > 0n, { message: "Pay in naira must be more than zero.", path: ["amountNgn"] })
      .nullable(),
  ),
  addedAt: z.string(), // ISO
  payoutChangedAt: z.string().nullable(), // ISO; starts the 48h hold
  /** ISO; set when the owner first approves a payment to them. Until then every payment to them needs the owner. */
  trustedAt: z.string().nullable().default(null),
  /** Legacy (Stellar edition): taken off the list once paid. No longer set. */
  removeAfterPaid: z.boolean().default(false),
  /** Paid only when the owner asks in the chat (no schedule, no invoice). Stays on the list. */
  oneTime: z.boolean().default(false),
});
export type Payee = z.infer<typeof PayeeSchema>;

/** Hold after an owner changes a payee's payout details (the "bank details changed" fraud). */
export const PAYOUT_CHANGE_HOLD_MS = 48 * 60 * 60 * 1000;
/** Payees added recently need their own approval tap. */
export const NEW_PAYEE_MS = 7 * 24 * 60 * 60 * 1000;

export function payoutHoldEndsAt(p: Pick<Payee, "payoutChangedAt">): Date | null {
  return p.payoutChangedAt ? new Date(Date.parse(p.payoutChangedAt) + PAYOUT_CHANGE_HOLD_MS) : null;
}

export function isOnPayoutHold(p: Pick<Payee, "payoutChangedAt">, now: Date): boolean {
  const end = payoutHoldEndsAt(p);
  return end !== null && now < end;
}

export function isNewPayee(p: Pick<Payee, "addedAt">, now: Date): boolean {
  return now.getTime() - Date.parse(p.addedAt) < NEW_PAYEE_MS;
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * EVM addresses must be lowercase hex in an Agent API policy ("EVM addresses
 * … must be lowercase hex"), and "`only` matches the exact entry". Detected by
 * format, not by a hand-kept list of chain ids. Other formats (Tron base58,
 * NEAR account ids) are case-sensitive or already lowercase and kept as is.
 */
export function normaliseAddress(address: string): string {
  const a = address.trim();
  return EVM_ADDRESS.test(a) ? a.toLowerCase() : a;
}

/**
 * Whether a payout may carry a memo. Not in the Sui edition (its treasury is USDC on Sui): the vault pays an address
 * only, and 1Click's quote, which pays everyone on other chains, has no field for a recipient memo.
 */
export function memoAllowed(treasury: PayoutToken): boolean {
  return treasury.chain !== "sui";
}

export const NO_MEMO_ON_SUI = "Bursr on Sui can't send a memo with a payment. Use an address that doesn't need one.";

/** The same payout: token, address (normalised) and memo. A payment is only made to the details it was planned with. */
export function samePayout(a: Payout, b: Payout): boolean {
  return a.token.assetId === b.token.assetId && normaliseAddress(a.address) === normaliseAddress(b.address) && (a.memo ?? null) === (b.memo ?? null);
}
