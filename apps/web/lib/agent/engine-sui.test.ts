import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionOutcome, ActionRequest, AgentAccount } from "../agent-account";
import type { Payout } from "../domain";
import { suiUsdcToken } from "../sui-network";
import { saveSignedSuiState } from "../sui-state";
import { createTestDb } from "../test-db";
import { rules } from "../test-fixtures";

// The agent's pay loop in the Sui edition: a payment only the owner may make
// (lib/sui-route.ts) is never tried and never retried; it waits for the owner,
// and goes out by itself once the owner's wallet allows the agent to pay it.

const fake = vi.hoisted(() => ({ account: null as AgentAccount | null }));
vi.mock("../agent-account", async (orig) => ({ ...(await orig<typeof import("../agent-account")>()), agentAccount: async () => fake.account! }));

import { runAgent } from "./engine";

const t = createTestDb();
afterAll(() => t.close());

const USDC = suiUsdcToken();
const M = 1_000_000n;
const BEN = `0x${"b2".repeat(32)}`;
const CY = `0x${"c3".repeat(32)}`;
const NOW = new Date("2026-12-09T10:00:00Z");
const sui = (address: string): Payout => ({ token: USDC, address, memo: null });
const signedList = (addresses: string[]) => JSON.stringify({ frozen: false, destinations: { mode: "only", list: addresses.map((address) => ({ action: "withdraw", chain: "sui", address, memo: null })) } });

let execute: ReturnType<typeof vi.fn<(req: ActionRequest, key: string) => Promise<ActionOutcome>>>;

beforeEach(async () => {
  await t.reset();
  await t.db.business.create({ data: { id: "main", name: "Stak", ownerAccountId: "stak.near", rules: JSON.stringify(rules({ treasury: USDC, payoutTokens: [USDC], timeZone: "UTC", autopilot: false })) } });
  const trusted = new Date("2026-11-01T00:00:00Z");
  for (const [id, name, address] of [["p_ben", "Ben", BEN], ["p_cy", "Cy", CY]]) {
    await t.db.payee.create({ data: { id, name, category: "supplier", payout: JSON.stringify(sui(address)), trustedAt: trusted, addedAt: trusted } });
  }
  // Signed: Ben is on the wallet's list, Cy isn't.
  await t.db.agentAccount.create({ data: { backend: "sui", agentId: `0x${"5a".repeat(32)}`, policy: signedList([BEN]) } });
  await saveSignedSuiState(t.db, { tzShifted: 840, orders: {} });
  await t.db.plan.create({
    data: {
      capLeftUsd: "0",
      status: "approved",
      items: {
        create: [
          { kind: "one_off", payeeId: "p_ben", payeeName: "Ben", forWhat: "Repairs", amountUsd: (20n * M).toString(), payout: JSON.stringify(sui(BEN)), placement: "in", dueKey: "oneoff:ben" },
          { kind: "one_off", payeeId: "p_cy", payeeName: "Cy", forWhat: "Cleaning", amountUsd: (10n * M).toString(), payout: JSON.stringify(sui(CY)), placement: "in", dueKey: "oneoff:cy" },
        ],
      },
    },
  });
  let n = 0;
  execute = vi.fn(async () => ({ status: "accepted", correlationId: `digest${++n}@900`, simulated: false }) as ActionOutcome);
  fake.account = {
    backend: "sui",
    status: async () => ({ backend: "sui", agentId: "vault", frozen: false, policy: {} as never, policyRevision: 1, spentThisWeekUsd: 0n, weekResetsAt: null, balances: { [USDC.assetId]: 500n * M } }),
    execute,
    preview: async () => ({ status: "accepted", correlationId: "preview", simulated: false }),
    outcome: async () => ({ state: "pending" }),
  };
});

const cy = () => t.db.planItem.findFirstOrThrow({ where: { payeeId: "p_cy" } });

describe("the agent's pay loop, Sui edition", () => {
  it("pays what the wallet allows; one the owner must pay is never tried, never retried and never failed", async () => {
    const first = await runAgent(t.db, { now: NOW });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).toMatchObject({ recipient: BEN });
    expect(first).toMatchObject({ attempted: 1, sent: 1, failed: 0, needsOwner: 1 });
    expect(await cy()).toMatchObject({ payStatus: "waiting", payCode: "owner", attempts: 0, retryAt: null });

    const again = await runAgent(t.db, { now: new Date(NOW.getTime() + 60 * 60_000) });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({ attempted: 0, failed: 0, needsOwner: 1 });
    expect(await cy()).toMatchObject({ payStatus: "waiting", payCode: "owner", attempts: 0 });

    const log = await t.db.auditEvent.findMany({ where: { actor: "agent" } });
    expect(log.filter((e) => e.kind === "needs_owner" && e.message.startsWith("I can't pay Cy"))).toHaveLength(1);
    expect(log.some((e) => e.message.startsWith("Started paying Cy") || e.message.startsWith("Started again: paying Cy"))).toBe(false);
    expect(log.some((e) => e.kind === "payment_failed")).toBe(false);
  });

  it("once the owner's wallet puts them on the list, the agent pays them itself", async () => {
    await runAgent(t.db, { now: NOW });
    expect((await cy()).payCode).toBe("owner");
    await t.db.agentAccount.update({ where: { id: "main" }, data: { policy: signedList([BEN, CY]) } });
    const r = await runAgent(t.db, { now: new Date(NOW.getTime() + 60_000) });
    expect(r).toMatchObject({ attempted: 1, sent: 1 });
    expect(execute.mock.calls.at(-1)![0]).toMatchObject({ recipient: CY });
    expect(await cy()).toMatchObject({ payStatus: "sent", payCode: null, payReason: null });
  });
});
