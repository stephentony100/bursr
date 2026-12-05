import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentAccount, ActionOutcome, ActionRequest } from "./agent-account";
import type { Payout } from "./domain";
import { payItem } from "./pay";
import { getPlan, type PlanItemView } from "./plans";
import type { quotePayout } from "./quotes";
import { suiUsdcToken } from "./sui-network";
import { addMaybeSigned, saveSignedSuiState } from "./sui-state";
import { createTestDb } from "./test-db";
import { rules, usd, USDT_TRON } from "./test-fixtures";

// lib/pay.ts in the Sui edition: each payment takes the route the vault allows
// (lib/sui-route.ts), from what the owner last signed: straight to a listed
// address, by standing order, or it waits for the owner, who pays it.

const t = createTestDb();
afterAll(() => t.close());

const USDC = suiUsdcToken();
const M = 1_000_000n;
const ADA = `0x${"a1".repeat(32)}`;
const BEN = `0x${"b2".repeat(32)}`;
const CY = `0x${"c3".repeat(32)}`;
const OWNER = `0x${"0e".repeat(32)}`;
// Wednesday 9 Dec 2026: the week of Monday 7 Dec (index 2971).
const WED = new Date("2026-12-09T10:00:00Z");
const DIGEST = "8Fq3mZ6bV1sYpXJr9t2u7wKcLdQe4hNgA5oRiTyUzE1x";

const sui = (address: string): Payout => ({ token: USDC, address, memo: null });

beforeEach(async () => {
  await t.reset();
  noQuote.mockClear();
  const r = rules({ treasury: USDC, payoutTokens: [USDC, USDT_TRON], timeZone: "UTC" });
  await t.db.business.create({ data: { id: "main", name: "Stak", ownerAccountId: `sui:${OWNER}`, rules: JSON.stringify(r) } });
  const trusted = new Date("2026-11-01T00:00:00Z");
  const people: [string, string, Payout, unknown][] = [
    ["p_ada", "Ada", sui(ADA), { amountUsd: usd(50), every: "week" }],
    ["p_ben", "Ben", sui(BEN), null],
    ["p_cy", "Cy", sui(CY), null],
    ["p_tron", "Tunde", { token: USDT_TRON, address: "TXYZ1234567890abcdefghijklmnopqrst", memo: null }, { amountUsd: usd(50), every: "week" }],
  ];
  for (const [id, name, payout, recurring] of people) {
    await t.db.payee.create({ data: { id, name, category: "staff", payout: JSON.stringify(payout), recurring: JSON.stringify(recurring), trustedAt: trusted, addedAt: trusted } });
  }
  // What the owner signed: Ada and Ben on the list (Cy isn't), and Ada's weekly order.
  const policy = { frozen: false, destinations: { mode: "only", list: [ADA, BEN, OWNER].map((address) => ({ action: "withdraw", chain: "sui", address, memo: null })) } };
  await t.db.agentAccount.create({ data: { backend: "sui", agentId: `0x${"5a".repeat(32)}`, policy: JSON.stringify(policy) } });
  await saveSignedSuiState(t.db, { tzShifted: 840, orders: { p_ada: { kind: 0, max: (50n * M).toString() }, p_tron: { kind: 0, max: (52n * M).toString() } } });
});

async function planItem(over: { kind: string; payeeId: string; payeeName: string; payout: Payout; amountUsd?: bigint; payPeriod?: string | null }): Promise<PlanItemView> {
  const plan = await t.db.plan.create({
    data: {
      capLeftUsd: "0",
      status: "approved",
      items: {
        create: [
          {
            kind: over.kind,
            payeeId: over.payeeId,
            payeeName: over.payeeName,
            forWhat: over.kind === "wages" ? "Weekly pay" : "Repairs",
            amountUsd: (over.amountUsd ?? 50n * M).toString(),
            payout: JSON.stringify(over.payout),
            placement: "in",
            payPeriod: over.payPeriod ?? null,
          },
        ],
      },
    },
  });
  return (await getPlan(t.db, plan.id))!.items[0];
}

function fakeAccount(answer: (req: ActionRequest) => ActionOutcome = () => ({ status: "accepted", correlationId: `${DIGEST}@812`, simulated: false })) {
  // The key is checked from the recorded calls.
  const execute = vi.fn<(req: ActionRequest, key: string) => Promise<ActionOutcome>>(async (req) => answer(req));
  const account: AgentAccount = {
    backend: "sui",
    status: async () => ({ backend: "sui", agentId: "vault", frozen: false, policy: {} as never, policyRevision: 1, spentThisWeekUsd: 0n, weekResetsAt: null, balances: { [USDC.assetId]: 500n * M } }),
    execute,
    preview: async () => ({ status: "accepted", correlationId: "preview", simulated: false }),
    outcome: async () => ({ state: "pending" }),
  };
  return { account, execute };
}

const noQuote = vi.fn<typeof quotePayout>(async () => {
  throw new Error("no quote is needed to pay USDC on Sui");
});
const row = (id: string) => t.db.planItem.findUniqueOrThrow({ where: { id } });

describe("payItem, Sui edition", () => {
  it("direct: a one-off to a listed address is vault::pay to their saved address, with no quote", async () => {
    const item = await planItem({ kind: "one_off", payeeId: "p_ben", payeeName: "Ben", payout: sui(BEN), amountUsd: 20n * M });
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("sent");
    expect(noQuote).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
    const [req, key] = execute.mock.calls[0];
    expect(req).toEqual({ kind: "withdraw", asset: USDC.assetId, chain: "sui", amount: 20n * M, recipient: BEN, memo: null });
    expect(key).toBe(`${item.id}:withdraw`);
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", references: JSON.stringify([`${DIGEST}@812`]), amountReceived: (20n * M).toString(), networkFee: "0" });
  });

  it("order: this week's pay is vault::pay_order for Ada's order and this week's index", async () => {
    const item = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-12-07" });
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("sent");
    expect(execute.mock.calls[0][0]).toEqual({ kind: "withdraw", asset: USDC.assetId, chain: "sui", amount: 50n * M, recipient: ADA, memo: null, order: { person: "p_ada", period: 2971 } });
    expect((await row(item.id)).payStatus).toBe("sent");
  });

  it("owner: a one-off to an address that isn't on the signed list waits for the owner; nothing is asked of the wallet", async () => {
    const item = await planItem({ kind: "one_off", payeeId: "p_cy", payeeName: "Cy", payout: sui(CY), amountUsd: 20n * M });
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    const r = await row(item.id);
    expect(r).toMatchObject({ payStatus: "waiting", payCode: "owner", attempts: 0, retryAt: null });
    expect(r.payReason).toBe("Cy isn't on your wallet's approved list yet, so the agent can't pay this. Pay it yourself.");
    const said = await t.db.auditEvent.findMany({ where: { kind: "needs_owner" } });
    expect(said).toHaveLength(1);
    expect(said[0].message).toContain("Pay it yourself.");
    expect(await t.db.auditEvent.count({ where: { kind: "payment_failed" } })).toBe(0);

    // Asked again, it says nothing new and still asks nothing of the wallet.
    await payItem(t.db, account, (await getPlan(t.db, (await row(item.id)).planId))!.items[0], noQuote, WED);
    expect(execute).not.toHaveBeenCalled();
    expect(await t.db.auditEvent.count({ where: { kind: "needs_owner" } })).toBe(1);
    expect((await row(item.id)).attempts).toBe(0);
  });

  it("owner: a past week waits for the owner", async () => {
    const item = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-11-30" });
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payCode: "owner", payReason: "This week has passed, so the agent can't pay it. Pay it yourself." });
  });

  it("owner: an order that may not have been signed isn't relied on", async () => {
    await addMaybeSigned(t.db, { payees: [], orders: ["p_ada"] });
    const item = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-12-07" });
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payCode: "owner", payReason: "Confirm your changes first, or pay it yourself." });
  });

  it("owner: someone on another chain waits for Bursr on Sui to go live, and no quote is asked for", async () => {
    const item = await planItem({ kind: "wages", payeeId: "p_tron", payeeName: "Tunde", payout: { token: USDT_TRON, address: "TXYZ1234567890abcdefghijklmnopqrst", memo: null }, payPeriod: "2026-12-07" });
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    expect(noQuote).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payCode: "owner", payReason: "Paying people on other chains starts when Bursr on Sui goes live." });
  });

  it("code 14: a week another payment already covered is final, says so plainly, and never says it needs you", async () => {
    const item = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-12-07" });
    const { account } = fakeAccount(() => ({ status: "refused", refusal: { code: "period_already_paid", layer: "policy", message: "Already paid for that week or month." } }));
    const status = await payItem(t.db, account, item, noQuote, WED);
    expect(status).not.toBe("waiting");
    const r = await row(item.id);
    expect(r.payReason ?? r.reason).toBe("Already paid for that week.");
    expect(r.retryAt).toBeNull();
    const log = await t.db.auditEvent.findMany();
    expect(log.some((e) => /needs you/i.test(e.message))).toBe(false);
    expect(log.some((e) => e.message.includes("already paid for that week"))).toBe(true);
  });

  it("a refusal from the wallet still goes through the usual self-repair (money short waits for money)", async () => {
    const item = await planItem({ kind: "one_off", payeeId: "p_ben", payeeName: "Ben", payout: sui(BEN), amountUsd: 20n * M });
    const { account } = fakeAccount(() => ({ status: "refused", refusal: { code: "insufficient_balance", layer: "balance", message: "Not enough money in your Bursr wallet." } }));
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(await row(item.id)).toMatchObject({ payCode: "funds", neededUsd: (20n * M).toString() });
  });
});
