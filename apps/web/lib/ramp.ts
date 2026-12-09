import { createHash } from "node:crypto";
import { checkSuiOfframp, LinqError, type LinqChain, type LinqClient, type SuiOfframpRequest, suiOfframpBody, usdcUnitsFromDecimal } from "./linq";
import { suiNetwork } from "./sui-network";

// Naira in and out. A ramp provider turns naira into USDC delivered to the
// business's vault ("on") and USDC from the vault into naira at a bank
// ("off"). Bursr talks to one provider through this interface:
// - practice: no real money. A fixed rate and made-up bank details; on the
//   Stellar test network the USDC moves on chain (lib/ramp-orders.ts). On the
//   Sui test network (makeSuiPracticeRamp) the vault really pays test USDC to a
//   Bursr stand-in for Linq's deposit address, and only the bank is simulated.
// - linq: Linq's business API (mainnet only, real money). Cash-out today;
//   naira in waits until Bursr is registered with Linq as a business.
// Each provider makes cash-out orders on one chain (`chain`): Stellar, or Sui
// (USDC on Sui, sent from the business's Sui vault).
// Amounts are integers: USD in micro-dollars (6 decimals), naira in kobo.

export type RampKind = "on" | "off";

/** The chain a provider's cash-out orders are on: where the vault sends the USDC. */
export type RampChain = LinqChain;

export class RampError extends Error {}

export interface RampQuote {
  ngnKobo: bigint;
  koboPerUsd: bigint;
  expiresAt: Date;
}

export interface BankAccount {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
}

export { NIGERIAN_BANKS, PRACTICE_BANK } from "./banks";

/** What a naira-in order came back with: where to send the naira, and what the provider locked on it. */
export interface OnRampOrder extends Omit<BankAccount, "bankCode"> {
  reference: string;
  providerOrderId: string | null;
  ngnKobo: bigint;
  feeKobo: bigint;
  expiresAt: Date | null;
}

/** What a cash-out order came back with: where the vault pays, and the amounts locked on it. */
export interface OffRampOrder {
  depositAddress: string;
  providerOrderId: string | null;
  usdMicros: bigint;
  ngnKobo: bigint;
  koboPerUsd: bigint;
  /** The bank account the provider says the order pays, when it says (Sui: checked against the request by lib/linq.ts and again by lib/pay.ts). */
  bank?: { bankCode: string; accountNumber: string };
}

/** A cash-out order to place. */
export interface OffRampRequest {
  orderId: string;
  usdMicros: bigint;
  ngnKobo: bigint;
  bank: BankAccount;
  customerRef: string;
  /** Where a failed payout's USDC comes back: on Sui, the business's vault id. */
  refundAddress: string;
  /** The chain the order is for. Must be the provider's own (refused otherwise); the provider's when left out. */
  chain?: RampChain;
  /**
   * Sui only: the person gets exactly `ngnKobo` and the provider works out the
   * USDC (rounded up; `usdMicros` is ignored). Otherwise the order is for
   * exactly `usdMicros` of USDC.
   */
  exactNgn?: boolean;
}

export interface RampProvider {
  name: "practice" | "linq";
  /** The chain this provider's cash-out orders are on. */
  chain: RampChain;
  quote(kind: RampKind, usdMicros: bigint): Promise<RampQuote>;
  /** Naira in: where the owner sends the naira, and the reference to use. `customerRef`: the verified person (Linq). */
  startOnRamp(p: { orderId: string; usdMicros: bigint; ngnKobo: bigint; deliverTo: string; customerRef: string }): Promise<OnRampOrder>;
  /** Naira out: the one-time address the vault pays the USDC to, and the amounts locked on the order (see OffRampRequest). */
  startOffRamp(p: OffRampRequest): Promise<OffRampOrder>;
  /** The name on a bank account, so the owner sees who they're paying before they confirm. */
  accountName(bankCode: string, accountNumber: string): Promise<string>;
  /** A cash-out order's status at the provider (Linq's words, e.g. "initiated"), asked right before the vault pays it. None in practice. */
  orderStatus?(providerOrderId: string): Promise<string>;
}

/** Naira for a USD amount. Naira in rounds up (the owner pays enough), naira out rounds down. */
export function ngnFor(usdMicros: bigint, koboPerUsd: bigint, kind: RampKind): bigint {
  const num = usdMicros * koboPerUsd;
  const whole = num / 1_000_000n;
  return kind === "on" && num % 1_000_000n !== 0n ? whole + 1n : whole;
}

export function formatNgn(kobo: bigint): string {
  const naira = (kobo / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `₦${naira}.${(kobo % 100n).toString().padStart(2, "0")}`;
}

/** Practice rate: ₦1,600 per $1. */
export const PRACTICE_KOBO_PER_USD = 160_000n;
const PRACTICE_MAX_USD = 100_000_000n; // $100 an order
const QUOTE_MS = 10 * 60 * 1000;

const CHAIN_NAME: Record<RampChain, string> = { stellar: "Stellar", sui: "Sui" };

/** Refuses an order for another chain than the provider's, or exact naira where only Sui has it. */
function checkOffRampChain(chain: RampChain, p: OffRampRequest) {
  if (p.chain && p.chain !== chain) throw new RampError(`This naira service is set up for ${CHAIN_NAME[chain]}, not ${CHAIN_NAME[p.chain]}.`);
  if (p.exactNgn && chain !== "sui") throw new RampError("Paying an exact naira amount is part of Bursr on Sui.");
}

function checkAmount(usdMicros: bigint, max: bigint) {
  if (usdMicros <= 0n) throw new RampError("Enter an amount more than zero.");
  if (usdMicros > max) throw new RampError(`In practice, one order can be up to $${max / 1_000_000n}.`);
}

/**
 * A practice provider. `sink`: the practice account that receives cash-out USDC (Bursr's test fee account on Stellar;
 * on Sui, Bursr's stand-in for Linq's deposit address: makeSuiPracticeRamp).
 */
export function makePracticeRamp(sink: () => string, chain: RampChain = "stellar"): RampProvider {
  if (chain === "sui") return makeSuiPracticeRamp(sink);
  return {
    ...practiceBase(chain),
    async startOffRamp(p) {
      checkOffRampChain(chain, p);
      if (p.exactNgn) throw new RampError("Practice payouts of an exact naira amount aren't ready yet.");
      return { depositAddress: sink(), providerOrderId: null, usdMicros: p.usdMicros, ngnKobo: p.ngnKobo, koboPerUsd: PRACTICE_KOBO_PER_USD };
    },
  };
}

/** What every practice provider shares: the fixed rate, made-up bank details for naira in, and any 10-digit account. */
function practiceBase(chain: RampChain): Omit<RampProvider, "startOffRamp"> {
  return {
    name: "practice",
    chain,
    async quote(kind, usdMicros) {
      checkAmount(usdMicros, PRACTICE_MAX_USD);
      return { ngnKobo: ngnFor(usdMicros, PRACTICE_KOBO_PER_USD, kind), koboPerUsd: PRACTICE_KOBO_PER_USD, expiresAt: new Date(Date.now() + QUOTE_MS) };
    },
    async startOnRamp({ orderId, ngnKobo }) {
      return { bankName: "Practice Bank (no real money)", accountNumber: "0000000000", accountName: "Bursr Practice", reference: orderId, providerOrderId: null, ngnKobo, feeKobo: 0n, expiresAt: null };
    },
    async accountName(_bankCode, accountNumber) {
      checkAccountNumber(accountNumber);
      return "Practice account holder";
    },
  };
}

/** A Sui practice order's id: "practice-" and a hash of its key, so the same key brings back the same order, as Linq's does. */
export const SUI_PRACTICE_ORDER_PREFIX = "practice-";

/** True for a Sui practice order's id, exactly as makeSuiPracticeRamp makes it ("practice-" and 24 hex). */
export function isSuiPracticeOrderId(id: string | null | undefined): boolean {
  return typeof id === "string" && /^practice-[0-9a-f]{24}$/.test(id);
}

/** Integer units as the decimal Linq writes ("31.25"), built as a string. */
function decimalText(units: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals);
  return `${units / scale}.${(units % scale).toString().padStart(decimals, "0")}`;
}

/**
 * The Sui test network's practice provider: the money side is real test USDC, the bank side is simulated.
 * - A naira payout or cash-out gets a made-up Linq order shaped like Linq's create answer (chain "sui", the network's
 *   USDC, status "initiated", the amounts at ₦1,600 per $1, Linq's own rounding: exact naira costs
 *   ceil(naira / rate) to the cent), run through the same request and answer checks as a real one (lib/linq.ts). Its
 *   deposit address is `sink()`: Bursr's testnet stand-in for Linq (SUI_PRACTICE_LINQ_ADDRESS, or the sponsor's own
 *   address: lib/sui-practice.ts), which the vault really pays. Up to $100 an order.
 * - The order's id is "practice-…": once the vault's payment to it is confirmed, its naira counts as reached the bank
 *   (lib/sui-practice.ts practiceLinqStatus). It has no live status before then: Bursr's own clock limits it.
 * - Naira in: made-up bank details to "send" the naira to; Bursr then adds test USDC to the vault (lib/sui-naira-in.ts).
 */
export function makeSuiPracticeRamp(sink: () => string): RampProvider {
  const base = practiceBase("sui");
  return {
    ...base,
    async startOffRamp(p) {
      checkOffRampChain("sui", p);
      // What the vault sends: exact naira costs Linq's ceil(naira / rate * 100) / 100; exact USDC is whole cents.
      let units: bigint;
      if (p.exactNgn) {
        if (p.ngnKobo <= 0n) throw new RampError("Enter an amount more than zero.");
        const wholeCents = (p.ngnKobo * 100n + PRACTICE_KOBO_PER_USD - 1n) / PRACTICE_KOBO_PER_USD;
        units = wholeCents * 10_000n;
      } else {
        cents(p.usdMicros);
        units = p.usdMicros;
      }
      checkAmount(units, PRACTICE_MAX_USD);
      const ngnKobo = p.exactNgn ? p.ngnKobo : ngnFor(units, PRACTICE_KOBO_PER_USD, "off");
      const req: SuiOfframpRequest = {
        chain: "sui",
        amount: p.exactNgn ? { ngnKobo: p.ngnKobo } : { usdcUnits: units },
        bankAccount: p.bank.accountNumber,
        bankCode: p.bank.bankCode,
        bankName: p.bank.bankName,
        accountName: p.bank.accountName,
        refundAddress: p.refundAddress,
        customerRef: p.customerRef,
        idempotencyKey: p.orderId,
      };
      try {
        const usdcType = suiNetwork().usdcType;
        suiOfframpBody(req); // the same refusals as a real order, before anything else
        const o = checkSuiOfframp(
          {
            id: `${SUI_PRACTICE_ORDER_PREFIX}${createHash("sha256").update(`sui:${p.orderId}`).digest("hex").slice(0, 24)}`,
            walletAddress: sink(),
            coinType: usdcType,
            chain: "sui",
            amountStableCoin: decimalText(units, 6),
            amountNGN: decimalText(ngnKobo, 2),
            rate: decimalText(PRACTICE_KOBO_PER_USD, 2),
            status: "initiated",
            bankAccount: p.bank.accountNumber,
            bankCode: p.bank.bankCode,
          },
          req,
          usdcType,
        );
        return {
          depositAddress: o.walletAddress,
          providerOrderId: o.id,
          usdMicros: o.usdcUnits,
          ngnKobo: o.ngnKobo,
          koboPerUsd: PRACTICE_KOBO_PER_USD,
          bank: { bankCode: p.bank.bankCode, accountNumber: p.bank.accountNumber },
        };
      } catch (e) {
        // In practice there's no service to ask again: a refused order is final, in the same words.
        if (e instanceof LinqError) throw new RampError(e.message);
        throw e;
      }
    },
  };
}

export const practiceRamp = makePracticeRamp(() => {
  throw new RampError("Practice cash-out needs Bursr's test fee account.");
});

function checkAccountNumber(accountNumber: string) {
  if (!/^\d{10}$/.test(accountNumber)) throw new RampError("A Nigerian account number has 10 digits.");
}

/** Linq's cash-out quotes are in whole cents of USDC. */
function cents(usdMicros: bigint): string {
  if (usdMicros % 10_000n !== 0n) throw new RampError("Enter the amount in dollars and cents, like 25.50.");
  return `${usdMicros / 1_000_000n}.${((usdMicros % 1_000_000n) / 10_000n).toString().padStart(2, "0")}`;
}

/**
 * Linq's business API: cash-out to a bank in USDC on `chain` (Stellar, or Sui
 * from the business's vault). Naira in is Linq's Stellar onramp, whatever the chain.
 */
export function makeLinqRamp(linq: LinqClient, chain: RampChain = "stellar"): RampProvider {
  return {
    name: "linq",
    chain,
    async quote(kind, usdMicros) {
      if (usdMicros <= 0n) throw new RampError("Enter an amount more than zero.");
      cents(usdMicros);
      // Display only: Linq locks the rate (and, for naira in, the naira amount) on the order.
      const koboPerUsd = BigInt(Math.round((kind === "on" ? await linq.onrampRate() : await linq.rate()) * 100));
      return { ngnKobo: ngnFor(usdMicros, koboPerUsd, kind), koboPerUsd, expiresAt: new Date(Date.now() + 9 * 60 * 1000) };
    },
    async startOnRamp({ usdMicros, deliverTo, customerRef }) {
      // For USDC the rate is /onramprate's NGN per USD, passed straight through (docs: "B2B onramp").
      const o = await linq.createOnramp({ customerRef, amountStableCoin: cents(usdMicros), walletAddress: deliverTo, rate: await linq.onrampRate() });
      return {
        bankName: o.bankName,
        accountNumber: o.accountNumber,
        accountName: o.accountName,
        reference: o.orderId,
        providerOrderId: o.orderId,
        ngnKobo: BigInt(Math.round(Number(o.amountNgn) * 100)),
        feeKobo: BigInt(Math.round(Number(o.fee ?? 0) * 100)),
        expiresAt: new Date(o.expiresAt),
      };
    },
    async startOffRamp(p) {
      checkOffRampChain(chain, p);
      const { orderId, usdMicros, ngnKobo, bank, customerRef, refundAddress } = p;
      if (chain === "sui") {
        // Exact naira: Linq works out the USDC ("ceiling rounding"); exact USDC: whole cents. The client checks the answer.
        if (p.exactNgn && ngnKobo <= 0n) throw new RampError("Enter an amount more than zero.");
        if (!p.exactNgn && usdMicros <= 0n) throw new RampError("Enter an amount more than zero.");
        if (!p.exactNgn) cents(usdMicros);
        const o = await linq.createOfframp({
          chain: "sui",
          amount: p.exactNgn ? { ngnKobo } : { usdcUnits: usdMicros }, // Sui USDC has 6 decimals, like micro-dollars
          bankAccount: bank.accountNumber,
          bankCode: bank.bankCode,
          bankName: bank.bankName,
          accountName: bank.accountName,
          refundAddress,
          customerRef,
          idempotencyKey: orderId,
        });
        return {
          depositAddress: o.walletAddress,
          providerOrderId: o.id,
          usdMicros: o.usdcUnits, // what the vault sends, rounded up
          ngnKobo: o.ngnKobo, // exact naira: checked equal to what was asked
          koboPerUsd: BigInt(Math.round(Number(o.rate) * 100)), // shown to the owner; the payout is amountNGN
          ...(o.bankAccount !== undefined || o.bankCode !== undefined ? { bank: { bankCode: (o.bankCode ?? bank.bankCode).trim(), accountNumber: (o.bankAccount ?? bank.accountNumber).trim() } } : {}),
        };
      }
      const o = await linq.createOfframp({ amountStableCoin: cents(usdMicros), bankAccount: bank.accountNumber, bankCode: bank.bankCode, bankName: bank.bankName, accountName: bank.accountName, refundAddress, customerRef, idempotencyKey: orderId });
      return {
        depositAddress: o.walletAddress,
        providerOrderId: o.id,
        usdMicros: usdcUnitsFromDecimal(o.amountStableCoin, 6),
        ngnKobo: BigInt(Math.round(Number(o.amountNGN) * 100)), // shown to the owner; Linq pays exactly amountNGN
        koboPerUsd: BigInt(Math.round(Number(o.rate) * 100)), // shown to the owner; the payout is amountNGN
      };
    },
    async accountName(bankCode, accountNumber) {
      checkAccountNumber(accountNumber);
      return linq.verifyBank(bankCode, accountNumber);
    },
    async orderStatus(providerOrderId) {
      return (await linq.status(providerOrderId)).status;
    },
  };
}
