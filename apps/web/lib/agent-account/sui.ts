import type { Policy } from "@near-intents-agent-api/sdk";
import type { PrismaClient } from "../generated/prisma/client";
import { rescale, USD_DECIMALS } from "../money";
import { readVault, sweepIntoVault, transactionStatus } from "../sui";
import { suiUsdcToken } from "../sui-network";
import { refusalForSuiVaultError } from "../sui-vault";
import type { ActionRequest } from "./evaluate";
import type { AccountStatus, ActionOutcome, AgentAccount, Outcome } from "./types";

// Live agent account on Sui (testnet): the business's Move vault
// (contracts/bursr-sui-vault). M3 only wires up balances and status; the agent
// does not yet sign payments here (M4). USDC sent straight to the vault's
// address is pulled in on every agent run (shieldArrivals), the same as the
// NEAR and Stellar editions.

export interface SuiVaultConfig {
  vaultId: string;
  /** The agent's own Sui key (not used to sign anything yet in M3). */
  agentSecret: string;
  /** The policy the owner last signed (payee names, caps in USD) as Bursr stores it. */
  policy: Policy;
  policyRevision: number;
  /** The business's database (a client limited to it): what Bursr's sponsor pays in fees for it counts toward its daily allowance. */
  db?: PrismaClient;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const PAY_NOT_READY = "Paying from your Sui wallet comes in the next update.";

export class SuiVaultAccount implements AgentAccount {
  readonly backend = "sui" as const;

  constructor(private readonly cfg: SuiVaultConfig) {}

  async status(): Promise<AccountStatus> {
    const v = await readVault(this.cfg.vaultId);
    const usdc = suiUsdcToken();
    const windowStarted = v.windowStartMs > 0;
    const windowEndMs = v.windowStartMs + WEEK_MS;
    const expired = windowStarted && Date.now() >= windowEndMs;
    return {
      backend: this.backend,
      agentId: this.cfg.vaultId,
      frozen: v.frozen,
      policy: { ...this.cfg.policy, frozen: v.frozen },
      policyRevision: this.cfg.policyRevision,
      spentThisWeekUsd: expired ? 0n : rescale(v.spentInWindow, usdc.decimals, USD_DECIMALS),
      // An expired window has no reset date: the next one starts with the next payment.
      weekResetsAt: windowStarted && !expired ? new Date(windowEndMs) : null,
      balances: { [usdc.assetId]: v.balance },
    };
  }

  // Deliberate M3 stub: Bursr can read the Sui wallet's balance and limits,
  // but doesn't yet move money out of it. Don't hide this behind a generic
  // error; the owner (and any caller) should see the plain reason.
  private refused(): ActionOutcome {
    return { status: "refused", refusal: { code: "policy_action_denied", layer: "policy", message: PAY_NOT_READY } };
  }

  execute(_req: ActionRequest, _idempotencyKey: string): Promise<ActionOutcome> {
    return Promise.resolve(this.refused());
  }

  preview(_req: ActionRequest): Promise<ActionOutcome> {
    return Promise.resolve(this.refused());
  }

  /**
   * Checks a payment by digest, for the settle loop that polls this between
   * every attempt (lib/pay.ts settle()): one read, never a wait, so polling
   * never blocks for up to a minute at a time (checkOutcome, in lib/sui.ts,
   * is for the owner's submit path right after executing, not for polling).
   */
  async outcome(correlationId: string): Promise<Outcome> {
    const s = await transactionStatus(correlationId);
    if (s.state === "pending") return { state: "pending", reason: "NOT_FOUND" };
    if (s.state === "done") return { state: "done", txHash: correlationId };
    const refusal = s.abortCode !== undefined ? refusalForSuiVaultError(s.abortCode) : null;
    return { state: "failed", txHash: correlationId, reason: refusal?.reason ?? "The payment failed on Sui, so nothing was sent." };
  }

  /**
   * Pulls USDC sent to the vault's address into its balance. Never throws
   * into the engine: a sweep failure is logged and treated as nothing swept,
   * the same as the other live backends.
   */
  async shieldArrivals(): Promise<{ asset: string; amount: bigint }[]> {
    const usdc = suiUsdcToken();
    try {
      const swept = await sweepIntoVault(this.cfg.vaultId, { db: this.cfg.db });
      if (swept.amount <= 0n) return [];
      return [{ asset: usdc.assetId, amount: swept.amount }];
    } catch (e) {
      // The message only: an error's cause chain could carry request details.
      console.error("Bursr couldn't pull money sent to your Sui wallet into its balance:", e instanceof Error ? e.message : String(e));
      return [];
    }
  }
}
