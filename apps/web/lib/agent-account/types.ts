import type { Policy } from "@near-intents-agent-api/sdk";
import type { ActionRequest, Refusal } from "./evaluate";

export type { ActionRequest, Refusal };

export interface AccountStatus {
  backend: "simulated" | "agent-api" | "stellar" | "sui";
  agentId: string;
  frozen: boolean;
  policy: Policy;
  policyRevision: number;
  /** USD counted this 7-day period, 6 decimals. */
  spentThisWeekUsd: bigint;
  weekResetsAt: Date | null;
  balances: Record<string, bigint>;
}

export type ActionOutcome =
  | { status: "refused"; refusal: Refusal }
  /** Live: accepted by the account; follow correlationId to the end. Dry-run: done at once. */
  | { status: "accepted"; correlationId: string; simulated: boolean };

/** Where an accepted action ended up. */
/** The wallet is paused already: pausing it again would only spend a network fee (Sui). */
export const ALREADY_PAUSED = "Payments are already paused.";
export class AlreadyPausedError extends Error {
  constructor() {
    super(ALREADY_PAUSED);
    this.name = "AlreadyPausedError";
  }
}

export interface Outcome {
  state: "pending" | "done" | "failed" | "refunded";
  /** Delivered amount (smallest units), only when done. */
  amountOut?: bigint;
  /** Transaction on the payee's chain (or the NEAR tx), when known. */
  txHash?: string;
  /** A link to that transaction on its chain's explorer, as the service reported it (Sui, through 1Click; lib/pay.ts keeps it only on its chain's explorer). */
  txUrl?: string;
  /** Sui, through 1Click: what 1Click says it sent back to the vault (REFUNDED, or INCOMPLETE_DEPOSIT), only when more than 0. */
  refund?: { status: "REFUNDED" | "INCOMPLETE_DEPOSIT"; amount: bigint };
  reason?: string;
  /**
   * Sui, through 1Click: where the swap delivers, as 1Click reports the original request (status quoteResponse). lib/pay.ts
   * compares it with the payee's saved details; any difference freezes the agent (spec §5).
   */
  deliveredTo?: { recipient: string; asset: string };
}

/**
 * The one interface all payment code uses (PRD §7). The agent can only ask;
 * the account decides. Owner actions (rules, payees, freeze) are NOT here:
 * they live in lib/owner-actions.ts and need the owner's session/signature.
 */
export interface AgentAccount {
  readonly backend: "simulated" | "agent-api" | "stellar" | "sui";
  status(): Promise<AccountStatus>;
  /** Asks the account to act. Same idempotency key → same outcome, never a second payment. */
  execute(req: ActionRequest, idempotencyKey: string): Promise<ActionOutcome>;
  /** Asks what the account would say, moving nothing. */
  preview(req: ActionRequest): Promise<ActionOutcome>;
  /** The current outcome of an accepted action. */
  outcome(correlationId: string): Promise<Outcome>;
  /**
   * Sui only: whether a payment already went out with this idempotency key (an earlier try whose result was unclear),
   * as the correlation id outcome() reads as paid; null when no payment used it. Throws when it can't tell.
   */
  alreadyPaid?(idempotencyKey: string): Promise<string | null>;
  /**
   * Sui only: a person's standing order as the wallet keeps it: whether a week or month was paid, and the latest one
   * (its period index). Null when they have none. Throws when it can't be read.
   */
  standingOrder?(person: string): Promise<{ paid: boolean; lastPeriod: number } | null>;
  /**
   * Sui only: the agent pauses all payments in the wallet itself (vault::freeze_payments; only the owner can turn them
   * back on). Throws when it can't.
   */
  freezePayments?(): Promise<void>;
  /** Live only: moves money that arrived in the legacy public pool into the balance payments spend from. */
  shieldArrivals?(): Promise<{ asset: string; amount: bigint }[]>;
}

/** A real account (Agent API on NEAR, or the Stellar or Sui vault), as opposed to practice mode's simulator. A Sui setup the network hasn't confirmed yet ("sui-pending") counts, so the owner's signed list keeps its trust rules. */
export function isLiveBackend(backend: string | null | undefined): boolean {
  return backend === "agent-api" || backend === "stellar" || backend === "sui" || backend === "sui-pending";
}
