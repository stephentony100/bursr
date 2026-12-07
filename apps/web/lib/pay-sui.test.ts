import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentAccount, ActionOutcome, ActionRequest } from "./agent-account";
import type { Payout } from "./domain";
import { holdSuiItem, PAYING_LEASE_MS, payItem, reclaimStuckPays, waitForOwner } from "./pay";
import { telegramOwnerSession } from "./owner";
import { changePayout, retryPayment } from "./owner-actions";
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

function fakeAccount(answer: (req: ActionRequest) => ActionOutcome = () => ({ status: "accepted", correlationId: `${DIGEST}@812`, simulated: false }), spentThisWeekUsd = 0n) {
  // The key is checked from the recorded calls.
  const execute = vi.fn<(req: ActionRequest, key: string) => Promise<ActionOutcome>>(async (req) => answer(req));
  const account: AgentAccount = {
    backend: "sui",
    status: async () => ({ backend: "sui", agentId: "vault", frozen: false, policy: {} as never, policyRevision: 1, spentThisWeekUsd, weekResetsAt: null, balances: { [USDC.assetId]: 500n * M } }),
    execute,
    preview: async () => ({ status: "accepted", correlationId: "preview", simulated: false }),
    outcome: async () => ({ state: "pending" }),
    alreadyPaid: async () => null,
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
    expect(r).toMatchObject({ payStatus: "waiting", payCode: "owner:unlisted", attempts: 0, retryAt: null });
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
    expect(await row(item.id)).toMatchObject({ payCode: "owner:past", payReason: "This week has passed, so the agent can't pay it. Pay it yourself." });
  });

  it("owner: an order that may not have been signed isn't relied on", async () => {
    await addMaybeSigned(t.db, { payees: [], orders: ["p_ada"] });
    const item = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-12-07" });
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payCode: "owner:unsigned", payReason: "Confirm your changes first, or pay it yourself." });
  });

  it("owner: someone on another chain waits for Bursr on Sui to go live, and no quote is asked for", async () => {
    const item = await planItem({ kind: "wages", payeeId: "p_tron", payeeName: "Tunde", payout: { token: USDT_TRON, address: "TXYZ1234567890abcdefghijklmnopqrst", memo: null }, payPeriod: "2026-12-07" });
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    expect(noQuote).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payCode: "owner:cross_chain_testnet", payReason: "Paying people on other chains starts when Bursr on Sui goes live." });
  });

  const periodPaid = () => fakeAccount(() => ({ status: "refused", refusal: { code: "period_already_paid", layer: "policy", message: "Already paid for that week or month." } }));

  it("code 14 with Bursr's own record of that week paid: set aside as already paid, plainly, never 'needs you'", async () => {
    const twin = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-12-07" });
    await t.db.planItem.update({ where: { id: twin.id }, data: { payStatus: "delivered" } });
    const item = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-12-07" });
    const status = await payItem(t.db, periodPaid().account, item, noQuote, WED);
    expect(status).not.toBe("waiting");
    const r = await row(item.id);
    expect(r).toMatchObject({ placement: "held", reason: "Already paid for that week.", retryAt: null });
    const log = await t.db.auditEvent.findMany();
    expect(log.some((e) => /needs you/i.test(e.message))).toBe(false);
    expect(log.some((e) => e.message.includes("already paid for that week"))).toBe(true);
  });

  it("code 14 with no record of that week paid (a later week was paid early): handed to the owner, who can still pay it", async () => {
    const item = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-12-07" });
    const { account } = periodPaid();
    const standingOrder = vi.fn<NonNullable<AgentAccount["standingOrder"]>>(async () => ({ paid: true, lastPeriod: 2972 }));
    account.standingOrder = standingOrder;
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(standingOrder).toHaveBeenCalledWith("p_ada");
    expect(await row(item.id)).toMatchObject({
      placement: "in",
      payStatus: "waiting",
      payCode: "owner:past",
      payReason: "The agent can't pay this week any more because a later week was already paid. Pay it yourself.",
    });
  });

  it("code 14, the wallet shows exactly this week paid and Bursr has no record: says so, never 'a later week'", async () => {
    const item = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-12-07" });
    const { account } = periodPaid();
    account.standingOrder = async () => ({ paid: true, lastPeriod: 2971 });
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(await row(item.id)).toMatchObject({
      payCode: "owner:past",
      payReason: "The wallet shows this week already paid, but Bursr has no record of it. Check with the person, then mark it paid another way.",
    });
  });

  it("code 14 and the wallet's order can't be read: it doesn't guess which week was paid", async () => {
    const item = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-12-07" });
    const { account } = periodPaid();
    account.standingOrder = async () => {
      throw new Error("timed out");
    };
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect((await row(item.id)).payReason).toBe(
      "The agent can't pay this week: the wallet shows this week or a later one already paid. Check with the person, then pay it yourself or mark it paid another way.",
    );
  });

  it("a week not started yet just waits: no 'pay it yourself', nothing asked of the wallet", async () => {
    const item = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-12-21" });
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "not_yet", payReason: "The agent will pay this when that week starts.", attempts: 0 });
    expect(await t.db.auditEvent.count({ where: { kind: "needs_owner" } })).toBe(0);
  });

  it("before handing over a payment whose last try may have gone through, the wallet is asked whether its key was used", async () => {
    const item = await planItem({ kind: "one_off", payeeId: "p_cy", payeeName: "Cy", payout: sui(CY), amountUsd: 20n * M });
    // The last try's result was unclear, so its key was kept.
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "waiting", payCode: "transient", attempts: 1 } });
    const { account, execute } = fakeAccount();
    const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => "already-paid:ab12");
    account.alreadyPaid = alreadyPaid;
    const view = (await getPlan(t.db, (await row(item.id)).planId))!.items[0];
    expect(await payItem(t.db, account, view, noQuote, WED)).toBe("sent");
    expect(execute).not.toHaveBeenCalled();
    expect(alreadyPaid).toHaveBeenCalledTimes(1);
    expect(alreadyPaid.mock.calls[0][0]).toBe(`${item.id}:withdraw:1`);
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", references: JSON.stringify(["already-paid:ab12"]), payCode: null, payReason: null });
    expect(await t.db.auditEvent.count({ where: { kind: "needs_owner" } })).toBe(0);

    // Key not used: handed to the owner as usual.
    const other = await planItem({ kind: "one_off", payeeId: "p_cy", payeeName: "Cy", payout: sui(CY), amountUsd: 20n * M });
    await t.db.planItem.update({ where: { id: other.id }, data: { payStatus: "waiting", payCode: "transient" } });
    const second = fakeAccount();
    expect(await payItem(t.db, second.account, (await getPlan(t.db, (await row(other.id)).planId))!.items[0], noQuote, WED)).toBe("waiting");
    expect((await row(other.id)).payCode).toBe("owner:unlisted");

    // The wallet can't be asked just now: it keeps waiting, never handed over while unsure.
    const third = await planItem({ kind: "one_off", payeeId: "p_cy", payeeName: "Cy", payout: sui(CY), amountUsd: 20n * M });
    await t.db.planItem.update({ where: { id: third.id }, data: { payStatus: "waiting", payCode: "transient" } });
    const offline = fakeAccount();
    offline.account.alreadyPaid = async () => {
      throw new Error("timed out");
    };
    await payItem(t.db, offline.account, (await getPlan(t.db, (await row(third.id)).planId))!.items[0], noQuote, WED);
    expect(await row(third.id)).toMatchObject({ payStatus: "waiting", payCode: "transient" });
  });

  it("only a try that may have gone through is checked: one never tried, or last refused for money, is handed over without asking", async () => {
    const fresh = await planItem({ kind: "one_off", payeeId: "p_cy", payeeName: "Cy", payout: sui(CY), amountUsd: 20n * M });
    const funds = await planItem({ kind: "one_off", payeeId: "p_cy", payeeName: "Cy", payout: sui(CY), amountUsd: 20n * M });
    await t.db.planItem.update({ where: { id: funds.id }, data: { payStatus: "waiting", payCode: "funds" } });
    const { account } = fakeAccount();
    const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => null);
    account.alreadyPaid = alreadyPaid;
    for (const it of [fresh, funds]) {
      const view = (await getPlan(t.db, (await row(it.id)).planId))!.items[0];
      expect(await payItem(t.db, account, view, noQuote, WED)).toBe("waiting");
      expect((await row(it.id)).payCode).toBe("owner:unlisted");
    }
    expect(alreadyPaid).not.toHaveBeenCalled();
  });

  it("a payment parked with the owner is never routed again by the agent, even when the wallet would now allow it", async () => {
    const item = await planItem({ kind: "one_off", payeeId: "p_cy", payeeName: "Cy", payout: sui(CY), amountUsd: 20n * M });
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    const policy = { frozen: false, destinations: { mode: "only", list: [ADA, BEN, CY, OWNER].map((address) => ({ action: "withdraw", chain: "sui", address, memo: null })) } };
    await t.db.agentAccount.update({ where: { id: "main" }, data: { policy: JSON.stringify(policy) } });
    const view = (await getPlan(t.db, (await row(item.id)).planId))!.items[0];
    expect(await payItem(t.db, account, view, noQuote, WED)).toBe("waiting");
    expect(execute).not.toHaveBeenCalled();
    expect((await row(item.id)).payCode).toBe("owner:unlisted");
  });

  it("the usual re-checks come first: a removed payee, one on a payout hold, and changed details are never paid or handed over", async () => {
    const { account, execute } = fakeAccount();
    const removed = await planItem({ kind: "one_off", payeeId: "p_ben", payeeName: "Ben", payout: sui(BEN), amountUsd: 20n * M });
    await t.db.payee.update({ where: { id: "p_ben" }, data: { removedAt: WED } });
    expect(await payItem(t.db, account, removed, noQuote, WED)).toBe("failed");
    expect((await row(removed.id)).payReason).toMatch(/You removed this person/);

    const held = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-12-07" });
    await t.db.payee.update({ where: { id: "p_ada" }, data: { payoutChangedAt: new Date(WED.getTime() - 60 * 60_000) } });
    expect(await payItem(t.db, account, held, noQuote, WED)).toBe("failed");
    expect((await row(held.id)).payReason).toMatch(/48-hour safety hold/);

    const changed = await planItem({ kind: "one_off", payeeId: "p_cy", payeeName: "Cy", payout: sui(CY), amountUsd: 20n * M });
    await t.db.payee.update({ where: { id: "p_cy" }, data: { payout: JSON.stringify(sui(BEN)) } });
    expect(await payItem(t.db, account, changed, noQuote, WED)).toBe("failed");
    expect((await row(changed.id)).payReason).toMatch(/payment details changed/);
    expect(execute).not.toHaveBeenCalled();
    expect(await t.db.auditEvent.count({ where: { kind: "needs_owner" } })).toBe(0);
  });

  it("a refusal from the wallet still goes through the usual self-repair (money short waits for money)", async () => {
    const item = await planItem({ kind: "one_off", payeeId: "p_ben", payeeName: "Ben", payout: sui(BEN), amountUsd: 20n * M });
    const { account } = fakeAccount(() => ({ status: "refused", refusal: { code: "insufficient_balance", layer: "balance", message: "Not enough money in your Bursr wallet." } }));
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    expect(await row(item.id)).toMatchObject({ payCode: "funds", neededUsd: (20n * M).toString() });
  });

  describe("after an unclear try, the wallet is asked first, so a payment that landed is never paid again", () => {
    // The last try's result was unclear (no try counted, key kept), but it went through: the vault's spending for the
    // week already includes it, so Bursr's own weekly-limit check would refuse, count a try and change the key.
    async function unclear(over: { amountUsd?: bigint } = {}) {
      const item = await planItem({ kind: "one_off", payeeId: "p_ben", payeeName: "Ben", payout: sui(BEN), amountUsd: over.amountUsd ?? 20n * M });
      await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "waiting", payCode: "transient", attempts: 0 } });
      return (await getPlan(t.db, (await row(item.id)).planId))!.items[0];
    }

    it("a landed try then a weekly-limit refusal: marked sent with the same key, and not paid again", async () => {
      const item = await unclear();
      const { account, execute } = fakeAccount(undefined, 1000n * M); // the week's limit is used up, including this payment
      const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => "already-paid:k0");
      account.alreadyPaid = alreadyPaid;
      expect(await payItem(t.db, account, item, noQuote, WED)).toBe("sent");
      expect(alreadyPaid).toHaveBeenCalledWith(`${item.id}:withdraw`);
      expect(execute).not.toHaveBeenCalled();
      expect(await row(item.id)).toMatchObject({ payStatus: "sent", attempts: 0, payCode: null, references: JSON.stringify(["already-paid:k0"]) });
    });

    it("the same before the largest-single-payment check", async () => {
      const item = await unclear({ amountUsd: 450n * M }); // over the $400 cap since the owner lowered it
      const { account, execute } = fakeAccount();
      account.alreadyPaid = async () => "already-paid:k0";
      expect(await payItem(t.db, account, item, noQuote, WED)).toBe("sent");
      expect(execute).not.toHaveBeenCalled();
      expect(await row(item.id)).toMatchObject({ payStatus: "sent", attempts: 0 });
    });

    it("a key not used: the usual checks run as before", async () => {
      const item = await unclear();
      const { account, execute } = fakeAccount(undefined, 1000n * M);
      expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
      expect(execute).not.toHaveBeenCalled();
      expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "budget", attempts: 1 });
    });

    it("the wallet can't be asked: it waits and keeps its key, never paying or refusing under a new one", async () => {
      const item = await unclear();
      const { account, execute } = fakeAccount(undefined, 1000n * M);
      account.alreadyPaid = async () => {
        throw new Error("timed out");
      };
      expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
      expect(execute).not.toHaveBeenCalled();
      const r = await row(item.id);
      expect(r).toMatchObject({ payStatus: "waiting", payCode: "transient", attempts: 0 });
      expect(r.retryAt!.getTime()).toBeGreaterThan(WED.getTime());
    });

    it("a landed try, then the person's details change: marked sent, not failed, and the key stays", async () => {
      const item = await unclear();
      await t.db.payee.update({ where: { id: "p_ben" }, data: { payout: JSON.stringify(sui(CY)) } });
      const { account, execute } = fakeAccount();
      const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => "already-paid:k0");
      account.alreadyPaid = alreadyPaid;
      expect(await payItem(t.db, account, item, noQuote, WED)).toBe("sent");
      expect(alreadyPaid).toHaveBeenCalledWith(`${item.id}:withdraw`);
      expect(execute).not.toHaveBeenCalled();
      expect(await row(item.id)).toMatchObject({ payStatus: "sent", attempts: 0, references: JSON.stringify(["already-paid:k0"]) });
      expect(await t.db.auditEvent.count({ where: { kind: "payment_failed" } })).toBe(0);
    });

    it("the same when the person was removed, or their details are on the 48-hour hold", async () => {
      const removed = await unclear();
      await t.db.payee.update({ where: { id: "p_ben" }, data: { removedAt: WED } });
      const { account } = fakeAccount();
      account.alreadyPaid = async () => "already-paid:k0";
      expect(await payItem(t.db, account, removed, noQuote, WED)).toBe("sent");

      await t.db.payee.update({ where: { id: "p_ben" }, data: { removedAt: null, payoutChangedAt: new Date(WED.getTime() - 60 * 60_000) } });
      const held = await unclear();
      expect(await payItem(t.db, account, held, noQuote, WED)).toBe("sent");
    });

    it("not landed and the details changed: failed, but on Sui the key stays (only the owner's own action moves it)", async () => {
      const item = await unclear();
      await t.db.payee.update({ where: { id: "p_ben" }, data: { payout: JSON.stringify(sui(CY)) } });
      const { account, execute } = fakeAccount();
      expect(await payItem(t.db, account, item, noQuote, WED)).toBe("failed");
      expect(execute).not.toHaveBeenCalled();
      expect(await row(item.id)).toMatchObject({ payStatus: "failed", attempts: 0 });
      expect((await row(item.id)).payReason).toMatch(/payment details changed/);
    });

    it("the wallet can't be asked and the details changed: it waits, never failed while it may have been paid", async () => {
      const item = await unclear();
      await t.db.payee.update({ where: { id: "p_ben" }, data: { payout: JSON.stringify(sui(CY)) } });
      const { account } = fakeAccount();
      account.alreadyPaid = async () => {
        throw new Error("timed out");
      };
      expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
      expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "transient", attempts: 0 });
    });

    it("the owner's 'Try again' asks first too: a landed key is marked sent, and the try count (the key) stays", async () => {
      const item = await unclear();
      const { account } = fakeAccount();
      const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => "already-paid:k0");
      account.alreadyPaid = alreadyPaid;
      await retryPayment(t.db, telegramOwnerSession(`sui:${OWNER}`), item.id, undefined, { account });
      expect(alreadyPaid).toHaveBeenCalledWith(`${item.id}:withdraw`);
      expect(await row(item.id)).toMatchObject({ payStatus: "sent", attempts: 0, references: JSON.stringify(["already-paid:k0"]) });
    });

    it("'Try again' with a key not used moves to a new key as before; unsure, it refuses rather than guess", async () => {
      const item = await unclear();
      const { account } = fakeAccount();
      await retryPayment(t.db, telegramOwnerSession(`sui:${OWNER}`), item.id, undefined, { account });
      expect(await row(item.id)).toMatchObject({ payStatus: "planned", attempts: 1 });

      const other = await unclear();
      account.alreadyPaid = async () => {
        throw new Error("timed out");
      };
      await expect(retryPayment(t.db, telegramOwnerSession(`sui:${OWNER}`), other.id, undefined, { account })).rejects.toThrow(/couldn't check/);
      expect(await row(other.id)).toMatchObject({ payStatus: "waiting", attempts: 0 });
    });

    it("'Try again' is refused for a payment delivered to details other than the saved ones", async () => {
      const item = await unclear();
      await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "failed", payCode: "delivery_mismatch" } });
      const { account } = fakeAccount();
      const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => null);
      account.alreadyPaid = alreadyPaid;
      await expect(retryPayment(t.db, telegramOwnerSession(`sui:${OWNER}`), item.id, undefined, { account })).rejects.toThrow(/can't be tried again/);
      expect(alreadyPaid).not.toHaveBeenCalled();
      expect(await row(item.id)).toMatchObject({ payStatus: "failed", payCode: "delivery_mismatch", attempts: 0 });
    });

    it("'Try again' moves the key on only if the payment is still as it was read", async () => {
      const item = await unclear();
      const { account } = fakeAccount();
      // While the wallet is asked, the agent takes it for a try under the current key.
      account.alreadyPaid = async () => {
        await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "paying", retryAt: new Date(WED.getTime() + PAYING_LEASE_MS) } });
        return null;
      };
      await expect(retryPayment(t.db, telegramOwnerSession(`sui:${OWNER}`), item.id, undefined, { account })).rejects.toThrow(/changed while/);
      expect(await row(item.id)).toMatchObject({ payStatus: "paying", attempts: 0 });
    });

    it("'Try again' never releases a payment handed to the owner", async () => {
      const item = await planItem({ kind: "one_off", payeeId: "p_cy", payeeName: "Cy", payout: sui(CY), amountUsd: 20n * M });
      const { account } = fakeAccount();
      expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
      await expect(retryPayment(t.db, telegramOwnerSession(`sui:${OWNER}`), item.id, undefined, { account })).rejects.toThrow("Use 'Pay it yourself' for this one.");
      expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:unlisted", attempts: 0 });
    });
  });

  describe("week boundaries the vault sees differently", () => {
    it("code 20 (the week passed between choosing the route and paying): handed to the owner as a past week, not failed", async () => {
      const item = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-12-07" });
      const { account } = fakeAccount(() => ({ status: "refused", refusal: { code: "period_past", layer: "policy", message: "That week or month has passed." } }));
      expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
      expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:past", payReason: "This week has passed, so the agent can't pay it. Pay it yourself.", attempts: 0 });
      expect(await t.db.auditEvent.count({ where: { kind: "payment_failed" } })).toBe(0);
    });

    it("code 15 (the week hasn't started for the vault yet): waits until the vault says, keeping its key", async () => {
      const item = await planItem({ kind: "wages", payeeId: "p_ada", payeeName: "Ada", payout: sui(ADA), payPeriod: "2026-12-14" });
      const later = new Date(WED.getTime() + 60 * 60_000);
      const message = "That week or month hasn't started yet. The agent will pay it when it does.";
      const { account } = fakeAccount(() => ({ status: "refused", refusal: { code: "policy_action_denied", layer: "policy", message, retryAt: later } }));
      expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
      expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "transient", payReason: message, attempts: 0, retryAt: later });
    });
  });
});

describe("a try cut short (the process stopped while the payment was 'paying')", () => {
  const LATER = new Date(WED.getTime() + PAYING_LEASE_MS + 60_000);

  async function cutShort() {
    const item = await planItem({ kind: "one_off", payeeId: "p_ben", payeeName: "Ben", payout: sui(BEN), amountUsd: 20n * M });
    const { account } = fakeAccount();
    let leased: Date | null = null;
    // The process stops mid-try: the payment never comes back.
    account.execute = async () => {
      leased = (await row(item.id)).retryAt;
      throw new Error("process stopped");
    };
    await payItem(t.db, account, item, noQuote, WED);
    // payItem's catch wrote "waiting"; a process that really stopped would have left it "paying" with its lease.
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "paying", payCode: null, payReason: null, retryAt: leased } });
    return { item, leased: leased as Date | null };
  }

  it("taking a Sui payment for a try sets a lease", async () => {
    const { leased } = await cutShort();
    expect(leased?.getTime()).toBe(WED.getTime() + PAYING_LEASE_MS);
  });

  it("before the lease runs out, it's left alone", async () => {
    const { item } = await cutShort();
    const { account } = fakeAccount();
    const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => null);
    account.alreadyPaid = alreadyPaid;
    expect(await reclaimStuckPays(t.db, account, new Date(WED.getTime() + 60_000))).toEqual({ sent: 0, back: 0 });
    expect(alreadyPaid).not.toHaveBeenCalled();
    expect((await row(item.id)).payStatus).toBe("paying");
  });

  it("lease run out and the key was used: marked sent", async () => {
    const { item } = await cutShort();
    const { account } = fakeAccount();
    const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => "already-paid:k0");
    account.alreadyPaid = alreadyPaid;
    expect(await reclaimStuckPays(t.db, account, LATER)).toEqual({ sent: 1, back: 0 });
    expect(alreadyPaid).toHaveBeenCalledWith(`${item.id}:withdraw`);
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", attempts: 0, references: JSON.stringify(["already-paid:k0"]) });
  });

  it("lease run out and the key wasn't used: back to waiting with the same key, then paid under it", async () => {
    const { item } = await cutShort();
    const { account, execute } = fakeAccount();
    expect(await reclaimStuckPays(t.db, account, LATER)).toEqual({ sent: 0, back: 1 });
    const r = await row(item.id);
    expect(r).toMatchObject({ payStatus: "waiting", payCode: "transient", attempts: 0, retryAt: LATER });
    expect(r.payReason).toMatch(/can't be paid twice/);
    const view = (await getPlan(t.db, r.planId))!.items[0];
    expect(await payItem(t.db, account, view, noQuote, LATER)).toBe("sent");
    expect(execute.mock.calls[0][1]).toBe(`${item.id}:withdraw`);
  });

  it("the wallet can't say: it stays 'paying' and its lease is extended", async () => {
    const { item } = await cutShort();
    const { account } = fakeAccount();
    account.alreadyPaid = async () => {
      throw new Error("timed out");
    };
    expect(await reclaimStuckPays(t.db, account, LATER)).toEqual({ sent: 0, back: 0 });
    const r = await row(item.id);
    expect(r.payStatus).toBe("paying");
    expect(r.retryAt!.getTime()).toBeGreaterThan(LATER.getTime());
  });

  it("the owner's own claim is never touched, and other editions are left as they are", async () => {
    const item = await planItem({ kind: "one_off", payeeId: "p_ben", payeeName: "Ben", payout: sui(BEN), amountUsd: 20n * M });
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "paying", payCode: "owner_paying:unlisted|c0ffee|", retryAt: WED } });
    const { account } = fakeAccount();
    const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => "already-paid:k0");
    account.alreadyPaid = alreadyPaid;
    expect(await reclaimStuckPays(t.db, account, LATER)).toEqual({ sent: 0, back: 0 });
    expect(alreadyPaid).not.toHaveBeenCalled();

    const stellar: AgentAccount = { ...account, backend: "stellar" };
    await t.db.planItem.update({ where: { id: item.id }, data: { payCode: null } });
    expect(await reclaimStuckPays(t.db, stellar, LATER)).toEqual({ sent: 0, back: 0 });
    expect((await row(item.id)).payStatus).toBe("paying");
  });
});

describe("changing someone's payout never re-pays money that may already have left the wallet", () => {
  const owner = () => telegramOwnerSession(`sui:${OWNER}`);
  async function failedBen(payCode: string | null = "final") {
    const item = await planItem({ kind: "one_off", payeeId: "p_ben", payeeName: "Ben", payout: sui(BEN), amountUsd: 20n * M });
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "failed", payCode, payReason: "Blocked.", attempts: 1 } });
    return item;
  }

  it("a payment delivered to the wrong details isn't reset: it stays failed for the owner", async () => {
    const item = await failedBen("delivery_mismatch");
    const { account } = fakeAccount();
    const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => null);
    account.alreadyPaid = alreadyPaid;
    await changePayout(t.db, owner(), "p_ben", sui(CY), WED, { account });
    expect(alreadyPaid).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "failed", payCode: "delivery_mismatch", attempts: 1, payout: JSON.stringify(sui(BEN)) });
  });

  it("a failed payment whose current key was used is marked sent (to the old address), not reset under a new key", async () => {
    const item = await failedBen();
    const { account } = fakeAccount();
    const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => "already-paid:k1");
    account.alreadyPaid = alreadyPaid;
    await changePayout(t.db, owner(), "p_ben", sui(CY), WED, { account });
    expect(alreadyPaid).toHaveBeenCalledWith(`${item.id}:withdraw:1`);
    expect(await row(item.id)).toMatchObject({ payStatus: "sent", attempts: 1, payout: JSON.stringify(sui(BEN)), references: JSON.stringify(["already-paid:k1"]) });
  });

  it("a normal failed payment is still tried again at the new address, under a new key", async () => {
    const item = await failedBen();
    const { account } = fakeAccount();
    await changePayout(t.db, owner(), "p_ben", sui(CY), WED, { account });
    expect(await row(item.id)).toMatchObject({ payStatus: "planned", payCode: null, attempts: 2, payout: JSON.stringify(sui(CY)) });
  });

  it("the wallet can't say: it stays failed (never reset while it may have been paid)", async () => {
    const item = await failedBen();
    const { account } = fakeAccount();
    account.alreadyPaid = async () => {
      throw new Error("timed out");
    };
    await changePayout(t.db, owner(), "p_ben", sui(CY), WED, { account });
    expect(await row(item.id)).toMatchObject({ payStatus: "failed", attempts: 1, payout: JSON.stringify(sui(BEN)) });
    expect((await t.db.payee.findUniqueOrThrow({ where: { id: "p_ben" } })).payout).toBe(JSON.stringify(sui(CY)));
  });
});

describe("a payment parked with the owner keeps its code when the wallet can't be asked", () => {
  const offline = () => {
    const { account, execute } = fakeAccount();
    const alreadyPaid = vi.fn<NonNullable<AgentAccount["alreadyPaid"]>>(async () => {
      throw new Error("timed out");
    });
    account.alreadyPaid = alreadyPaid;
    return { account, execute, alreadyPaid };
  };

  it("parked as owner:*: payItem and holdSuiItem leave it with the owner", async () => {
    const item = await planItem({ kind: "one_off", payeeId: "p_cy", payeeName: "Cy", payout: sui(CY), amountUsd: 20n * M });
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "waiting", payCode: "owner:unlisted", payReason: "Pay it yourself." } });
    const { account, execute } = offline();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("waiting");
    await holdSuiItem(t.db, account, item, { via: "owner", kind: "unlisted", reason: "Pay it yourself." }, WED);
    expect(execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "waiting", payCode: "owner:unlisted", payReason: "Pay it yourself." });
  });

  it("parked by another run while this one asked the wallet: keeps owner:*, only when to ask again moves", async () => {
    const item = await planItem({ kind: "one_off", payeeId: "p_cy", payeeName: "Cy", payout: sui(CY), amountUsd: 20n * M });
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "waiting", payCode: "transient" } });
    const { account } = offline();
    account.alreadyPaid = async () => {
      await t.db.planItem.update({ where: { id: item.id }, data: { payCode: "owner:unlisted", payReason: "Pay it yourself." } });
      throw new Error("timed out");
    };
    const view = (await getPlan(t.db, (await row(item.id)).planId))!.items[0];
    expect(await payItem(t.db, account, view, noQuote, WED)).toBe("waiting");
    const r = await row(item.id);
    expect(r).toMatchObject({ payStatus: "waiting", payCode: "owner:unlisted", payReason: "Pay it yourself.", attempts: 0 });
    expect(r.retryAt!.getTime()).toBeGreaterThan(WED.getTime());
  });

  it("being paid by the owner (owner_paying:*): untouched, its claim's lease included", async () => {
    const item = await planItem({ kind: "one_off", payeeId: "p_cy", payeeName: "Cy", payout: sui(CY), amountUsd: 20n * M });
    const until = new Date(WED.getTime() + 5 * 60_000);
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "paying", payCode: "owner_paying:unlisted|c0ffee|", retryAt: until } });
    const { account } = offline();
    await payItem(t.db, account, item, noQuote, WED);
    expect(await reclaimStuckPays(t.db, account, new Date(until.getTime() + PAYING_LEASE_MS))).toEqual({ sent: 0, back: 0 });
    expect(await row(item.id)).toMatchObject({ payStatus: "paying", payCode: "owner_paying:unlisted|c0ffee|", retryAt: until });
  });
});

describe("the agent never touches a payment the owner is making", () => {
  const CLAIM = "owner_paying:unlisted|c0ffee|";

  it("a stale 'planned' copy reaching payItem after the owner claimed it leaves the claim alone and pays nothing", async () => {
    const item = await planItem({ kind: "one_off", payeeId: "p_ben", payeeName: "Ben", payout: sui(BEN), amountUsd: 20n * M });
    // The owner claimed it ("Pay it yourself") after this copy was read.
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "paying", payCode: CLAIM, retryAt: new Date(WED.getTime() + 5 * 60_000) } });
    const { account, execute } = fakeAccount();
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("paying");
    expect(execute).not.toHaveBeenCalled();
    expect(await row(item.id)).toMatchObject({ payStatus: "paying", payCode: CLAIM, references: "[]" });
  });

  it("a refusal recorded after a try never overwrites a claim made meanwhile", async () => {
    const item = await planItem({ kind: "one_off", payeeId: "p_ben", payeeName: "Ben", payout: sui(BEN), amountUsd: 20n * M });
    const { account, execute } = fakeAccount();
    execute.mockImplementationOnce(async () => {
      await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "paying", payCode: CLAIM } });
      return { status: "refused", refusal: { code: "insufficient_balance", layer: "balance", message: "Not enough money." } };
    });
    expect(await payItem(t.db, account, item, noQuote, WED)).toBe("paying");
    expect(await row(item.id)).toMatchObject({ payStatus: "paying", payCode: CLAIM, attempts: 0 });
    expect(await t.db.auditEvent.count({ where: { kind: { in: ["payment_waiting", "payment_failed"] } } })).toBe(0);
  });

  it("handing to the owner doesn't overwrite a claim either", async () => {
    const item = await planItem({ kind: "one_off", payeeId: "p_cy", payeeName: "Cy", payout: sui(CY), amountUsd: 20n * M });
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "paying", payCode: CLAIM } });
    expect(await waitForOwner(t.db, item, "unlisted", "Pay it yourself.")).toBe("paying");
    expect(await row(item.id)).toMatchObject({ payStatus: "paying", payCode: CLAIM });
    expect(await t.db.auditEvent.count({ where: { kind: "needs_owner" } })).toBe(0);
  });
});
