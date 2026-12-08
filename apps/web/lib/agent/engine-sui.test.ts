import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionOutcome, ActionRequest, AgentAccount } from "../agent-account";
import type { Payout } from "../domain";
import { suiUsdcToken } from "../sui-network";
import { NAIRA_BANK } from "../naira-payee";
import { releaseUnsignedWaits, saveSignedSuiState } from "../sui-state";
import { createTestDb } from "../test-db";
import { rules } from "../test-fixtures";

// The agent's pay loop in the Sui edition: a payment only the owner may make
// (lib/sui-route.ts) is never tried, retried or routed again: it stays with
// the owner (only "confirm your changes first" goes back to the agent, once
// the owner confirms). A week that hasn't started yet just waits for it.

const fake = vi.hoisted(() => ({ account: null as AgentAccount | null, ramp: null as unknown }));
vi.mock("../agent-account", async (orig) => ({ ...(await orig<typeof import("../agent-account")>()), agentAccount: async () => fake.account! }));
// The naira provider (Linq, faked: no network): each order's deposit address and amounts.
vi.mock("../ramp-orders", async (orig) => ({ ...(await orig<typeof import("../ramp-orders")>()), rampProvider: () => fake.ramp }));

import { runAgent } from "./engine";
import { needsYou } from "./view";
import { prepareAgentRun } from "../plans";
import type { quotePayout } from "../quotes";
import { runToolForTest } from "./chat";

const t = createTestDb();
afterAll(() => t.close());

const USDC = suiUsdcToken();
const M = 1_000_000n;
const ADA = `0x${"a1".repeat(32)}`;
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
  await t.db.payee.create({
    data: { id: "p_ada", name: "Ada", category: "staff", payout: JSON.stringify(sui(ADA)), recurring: JSON.stringify({ amountUsd: (50n * M).toString(), every: "week" }), trustedAt: trusted, addedAt: trusted },
  });
  // Signed: Ben is on the wallet's list, Cy isn't.
  await t.db.agentAccount.create({ data: { backend: "sui", agentId: `0x${"5a".repeat(32)}`, policy: signedList([BEN]) } });
  await saveSignedSuiState(t.db, { tzShifted: 840, orders: { p_ada: { kind: 0, max: (50n * M).toString() } } });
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
    expect(await cy()).toMatchObject({ payStatus: "waiting", payCode: "owner:unlisted", attempts: 0, retryAt: null });

    const again = await runAgent(t.db, { now: new Date(NOW.getTime() + 60 * 60_000) });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({ attempted: 0, failed: 0, needsOwner: 1 });
    expect(await cy()).toMatchObject({ payStatus: "waiting", payCode: "owner:unlisted", attempts: 0 });

    const log = await t.db.auditEvent.findMany({ where: { actor: "agent" } });
    expect(log.filter((e) => e.kind === "needs_owner" && e.message.startsWith("I can't pay Cy"))).toHaveLength(1);
    expect(log.some((e) => e.message.startsWith("Started paying Cy") || e.message.startsWith("Started again: paying Cy"))).toBe(false);
    expect(log.some((e) => e.kind === "payment_failed")).toBe(false);
  });

  it("what's handed to the owner stays with the owner: never routed again, even once the wallet would allow it", async () => {
    await runAgent(t.db, { now: NOW });
    expect((await cy()).payCode).toBe("owner:unlisted");
    await t.db.agentAccount.update({ where: { id: "main" }, data: { policy: signedList([BEN, CY]) } });
    const r = await runAgent(t.db, { now: new Date(NOW.getTime() + 60_000) });
    expect(r).toMatchObject({ attempted: 0, needsOwner: 1 });
    expect(execute).toHaveBeenCalledTimes(1); // Ben only, in the first run
    expect((await cy()).payCode).toBe("owner:unlisted");
  });

  async function adaWeek(payPeriod: string, payCode: string | null = null) {
    const plan = await t.db.plan.findFirstOrThrow();
    return t.db.planItem.create({
      data: {
        planId: plan.id,
        kind: "wages",
        payeeId: "p_ada",
        payeeName: "Ada",
        forWhat: "Weekly pay",
        amountUsd: (50n * M).toString(),
        payout: JSON.stringify(sui(ADA)),
        placement: "in",
        dueKey: `p_ada@${payPeriod}`,
        payPeriod,
        ...(payCode ? { payStatus: "waiting", payCode, payReason: "This week has passed, so the agent can't pay it. Pay it yourself." } : {}),
      },
    });
  }

  it("a parked past week isn't routed again, even when its week would now allow it", async () => {
    // Parked as past; this week's order would pay it if it were routed again (e.g. the owner moved the time zone).
    const parked = await adaWeek("2026-12-07", "owner:past");
    await runAgent(t.db, { now: NOW });
    expect(execute.mock.calls.some(([req]) => req.kind === "withdraw" && req.recipient === ADA)).toBe(false);
    expect(await t.db.planItem.findUniqueOrThrow({ where: { id: parked.id } })).toMatchObject({ payStatus: "waiting", payCode: "owner:past", attempts: 0 });
  });

  it("a week not started yet waits, and is paid by its order once the week before it starts (the period boundary)", async () => {
    const later = await adaWeek("2026-12-21");
    const ada = () => t.db.planItem.findUniqueOrThrow({ where: { id: later.id } });
    const first = await runAgent(t.db, { now: NOW });
    expect(first.needsOwner).toBe(1); // Cy only
    expect(await ada()).toMatchObject({ payStatus: "waiting", payCode: "not_yet", payReason: "The agent will pay this when that week starts." });
    // Sunday 13 Dec, a second before midnight (UTC): still two weeks ahead.
    await runAgent(t.db, { now: new Date("2026-12-13T23:59:59Z") });
    expect((await ada()).payCode).toBe("not_yet");
    // Monday 14 Dec: the week of 21 Dec is next week's, which the order may pay.
    await runAgent(t.db, { now: new Date("2026-12-14T00:00:01Z") });
    expect(execute.mock.calls.at(-1)![0]).toMatchObject({ recipient: ADA, order: { person: "p_ada", period: 2973 } });
    expect(await ada()).toMatchObject({ payStatus: "sent", payCode: null, payReason: null, attempts: 0 });
    expect((await t.db.auditEvent.findMany({ where: { kind: "needs_owner" } })).some((e) => e.message.startsWith("I can't pay Ada"))).toBe(false);
  });

  it("one that waited only for the owner to confirm their changes is paid by the agent once they do", async () => {
    const waiting = await adaWeek("2026-12-07", "owner:unsigned");
    await runAgent(t.db, { now: NOW });
    expect(execute.mock.calls.some(([req]) => req.kind === "withdraw" && req.recipient === ADA)).toBe(false);
    await releaseUnsignedWaits(t.db); // what a confirmed rules_update does (lib/sui-owner.ts)
    await runAgent(t.db, { now: new Date(NOW.getTime() + 60_000) });
    expect(execute.mock.calls.at(-1)![0]).toMatchObject({ recipient: ADA, order: { person: "p_ada", period: 2971 } });
    expect(await t.db.planItem.findUniqueOrThrow({ where: { id: waiting.id } })).toMatchObject({ payStatus: "sent", payCode: null });
  });

  it("before handing one over, a last try that may have gone through is checked: if it did, it's recorded as sent", async () => {
    // Cy's last try was unclear (its key was kept); the wallet says that key was used.
    const item = await cy();
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "waiting", payCode: "transient", attempts: 1, retryAt: null } });
    const alreadyPaid = vi.fn(async () => "already-paid:cc");
    fake.account!.alreadyPaid = alreadyPaid;
    const r = await runAgent(t.db, { now: NOW });
    expect(alreadyPaid).toHaveBeenCalledWith(`${item.id}:withdraw:1`);
    expect(execute.mock.calls.some(([req]) => req.kind === "withdraw" && req.recipient === CY)).toBe(false);
    expect(r).toMatchObject({ needsOwner: 0, failed: 0 });
    expect(await cy()).toMatchObject({ payStatus: "sent", references: JSON.stringify(["already-paid:cc"]) });
  });

  describe("a try cut short (the process stopped while the payment was 'paying')", () => {
    const ben = () => t.db.planItem.findFirstOrThrow({ where: { payeeId: "p_ben" } });
    const stuck = async (lease: Date) => {
      const item = await ben();
      await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "paying", payCode: null, retryAt: lease } });
      return item;
    };

    it("its lease not run out: left alone, not paid again", async () => {
      await stuck(new Date(NOW.getTime() + 5 * 60_000));
      await runAgent(t.db, { now: NOW });
      expect(execute.mock.calls.some(([req]) => req.kind === "withdraw" && req.recipient === BEN)).toBe(false);
      expect((await ben()).payStatus).toBe("paying");
    });

    it("lease run out, the key used: recorded as sent, not paid again", async () => {
      const item = await stuck(new Date(NOW.getTime() - 60_000));
      const alreadyPaid = vi.fn(async () => "already-paid:bb");
      fake.account!.alreadyPaid = alreadyPaid;
      const r = await runAgent(t.db, { now: NOW });
      expect(alreadyPaid).toHaveBeenCalledWith(`${item.id}:withdraw`);
      expect(execute.mock.calls.some(([req]) => req.kind === "withdraw" && req.recipient === BEN)).toBe(false);
      expect(r.sent).toBe(1);
      expect(await ben()).toMatchObject({ payStatus: "sent", references: JSON.stringify(["already-paid:bb"]) });
    });

    it("lease run out, the key not used: tried again in the same run under the same key", async () => {
      const item = await stuck(new Date(NOW.getTime() - 60_000));
      fake.account!.alreadyPaid = async () => null;
      await runAgent(t.db, { now: NOW });
      const paidBen = execute.mock.calls.filter(([req]) => req.kind === "withdraw" && req.recipient === BEN);
      expect(paidBen).toHaveLength(1);
      expect(paidBen[0][1]).toBe(`${item.id}:withdraw`);
      expect(await ben()).toMatchObject({ payStatus: "sent", attempts: 0 });
    });
  });

  it("a payday twin already paid is set aside before any route is asked", async () => {
    // Two of Ada's pay for the same (past) week: the non-atomic dueKey check let both in, and the first was sent.
    // Routed first, the twin would be handed to the owner as a past week.
    const first = await adaWeek("2026-11-30");
    await t.db.planItem.update({ where: { id: first.id }, data: { payStatus: "sent" } });
    const twin = await adaWeek("2026-11-30");
    await runAgent(t.db, { now: NOW });
    expect(await t.db.planItem.findUniqueOrThrow({ where: { id: twin.id } })).toMatchObject({ placement: "held", reason: "Already paid for this payday", payCode: null });
    expect(await t.db.auditEvent.count({ where: { kind: "needs_owner", message: { startsWith: "I can't pay Ada" } } })).toBe(0);
    expect(execute.mock.calls.some(([req]) => req.kind === "withdraw" && req.recipient === ADA)).toBe(false);
  });

  it("the owner sees what's handed to them in plain words; a week not started yet isn't theirs to see", async () => {
    await adaWeek("2026-12-21");
    await runAgent(t.db, { now: NOW });
    const mine = (await needsYou(t.db)).filter((n) => n.payeeName !== "");
    expect(mine.map((n) => [n.payeeName, n.kind, n.reason])).toEqual([["Cy", "owner", "Cy isn't on your wallet's approved list yet, so the agent can't pay this. Pay it yourself."]]);
    // The chat's agent gets the plain reason, never a code.
    const { out } = await runToolForTest(t.db, {} as never, "needs_you", {}, "What needs me?");
    expect(out).toEqual([expect.objectContaining({ what: "Cy isn't on your wallet's approved list yet, so the agent can't pay this. Pay it yourself.", to: "Cy" })]);
  });

  it("the owner's buttons for it: pay it yourself (as a one-off here), and the agent may try again for this kind", async () => {
    await runAgent(t.db, { now: NOW });
    const [n] = (await needsYou(t.db)).filter((x) => x.kind === "owner");
    expect(n.ownerPay).toEqual({ payKind: "pay_owner", canRelease: true });
    const past = await adaWeek("2026-11-30", "owner:past");
    const forPast = (await needsYou(t.db)).find((x) => x.itemId === past.id)!;
    expect(forPast.ownerPay).toEqual({ payKind: "pay_order_owner", canRelease: false });
  });

  it("one the owner is paying is never taken by the agent; if that approval lapsed unsent, it goes back to the owner", async () => {
    const item = await cy();
    const until = new Date(NOW.getTime() + 5 * 60_000);
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "paying", payCode: "owner_paying:unlisted", payReason: "Pay it yourself.", retryAt: until } });
    const r = await runAgent(t.db, { now: NOW });
    expect(execute.mock.calls.some(([req]) => req.kind === "withdraw" && req.recipient === CY)).toBe(false);
    expect(r.attempted).toBe(1); // Ben only
    expect(await cy()).toMatchObject({ payStatus: "paying", payCode: "owner_paying:unlisted" });

    await runAgent(t.db, { now: new Date(until.getTime() + 1) });
    expect(await cy()).toMatchObject({ payStatus: "waiting", payCode: "owner:unlisted", retryAt: null, payReason: "Pay it yourself." });
    expect(execute.mock.calls.some(([req]) => req.kind === "withdraw" && req.recipient === CY)).toBe(false);
  });

  describe("a claim the owner makes while the agent runs survives every agent write", () => {
    const CLAIM = "owner_paying:unlisted|c1|";
    const claim = (id: string) => t.db.planItem.update({ where: { id }, data: { payStatus: "paying", payCode: CLAIM } });

    it("waiting for money: not written over the owner's claim", async () => {
      // Cy is on the list now, so the agent would pay Cy straight, but Ben's payment leaves too little.
      await t.db.agentAccount.update({ where: { id: "main" }, data: { policy: signedList([BEN, CY]) } });
      let balance = 25n * M;
      fake.account!.status = async () => ({ backend: "sui", agentId: "vault", frozen: false, policy: {} as never, policyRevision: 1, spentThisWeekUsd: 0n, weekResetsAt: null, balances: { [USDC.assetId]: balance } });
      const cyItem = await cy();
      execute.mockImplementationOnce(async () => {
        // While Ben is being paid, the owner presses "Pay it yourself" for Cy.
        await claim(cyItem.id);
        balance = 5n * M;
        return { status: "accepted", correlationId: "digest1@900", simulated: false };
      });
      await runAgent(t.db, { now: NOW });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(await cy()).toMatchObject({ payStatus: "paying", payCode: CLAIM });
    });

    it("a payday twin set aside: not written over the owner's claim", async () => {
      const plan = await t.db.plan.findFirstOrThrow();
      const twin = (over: Record<string, unknown>) =>
        t.db.planItem.create({ data: { planId: plan.id, kind: "wages", payeeId: "p_cy", payeeName: "Cy", forWhat: "Weekly pay", amountUsd: (10n * M).toString(), payout: JSON.stringify(sui(CY)), placement: "in", dueKey: "p_cy@2026-12-04", ...over } });
      await twin({ payStatus: "sent" });
      const second = await twin({});
      execute.mockImplementationOnce(async () => {
        await claim(second.id);
        return { status: "accepted", correlationId: "digest1@900", simulated: false };
      });
      await runAgent(t.db, { now: NOW });
      expect(await t.db.planItem.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ placement: "in", payStatus: "paying", payCode: CLAIM });
    });
  });
});
describe("pay fixed in naira, Sui edition", () => {
  const naira: Payout = { token: NAIRA_BANK, address: "058:0123456789", memo: "KEMI ADE" };
  beforeEach(async () => {
    const trusted = new Date("2026-11-01T00:00:00Z");
    await t.db.payee.create({
      data: { id: "p_kemi", name: "Kemi", category: "staff", payout: JSON.stringify(naira), recurring: JSON.stringify({ amountUsd: (50n * M).toString(), amountNgn: "8000000", every: "week" }), trustedAt: trusted, addedAt: trusted },
    });
    // ₦80,000 signed at ₦1,600 per $1: ceiling $52.50.
    await saveSignedSuiState(t.db, { tzShifted: 840, orders: { p_ada: { kind: 0, max: (50n * M).toString() }, p_kemi: { kind: 0, max: "52500000", ngn: "8000000", koboPerUsd: "160000" } } });
  });
  async function kemiWeek(amountUsd: bigint, dueOn = "2026-12-11", payeeId = "p_kemi") {
    const plan = await t.db.plan.findFirstOrThrow();
    const quote = JSON.stringify({ amountIn: amountUsd.toString(), minAmountIn: amountUsd.toString(), amountOut: "8000000", withdrawFee: "0", timeEstimateSec: 60, at: NOW.toISOString(), rate: "160000", ngnKobo: "8000000" });
    return t.db.planItem.create({
      data: { planId: plan.id, kind: "wages", payeeId, payeeName: payeeId === "p_kemi" ? "Kemi" : "Tolu", forWhat: "Weekly pay", amountUsd: amountUsd.toString(), payout: JSON.stringify(naira), placement: "in", dueKey: `${payeeId}@${dueOn}`, dueOn, payPeriod: "2026-12-07", quote },
    });
  }

  it("today's price above the signed ceiling waits for the owner with the plain card, and is never tried", async () => {
    const item = await kemiWeek(53_340_000n);
    const r = await runAgent(t.db, { now: NOW });
    expect(await t.db.planItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ payStatus: "waiting", payCode: "owner:rate", payReason: "₦80,000 now costs $53.34, up from $50.00. Pay it?", attempts: 0 });
    expect(execute.mock.calls.some(([req]) => "recipient" in req && req.recipient === naira.address)).toBe(false);
    expect(r.needsOwner).toBeGreaterThanOrEqual(1);
    const card = (await needsYou(t.db, NOW)).find((n) => n.itemId === item.id)!;
    expect(card).toMatchObject({ kind: "owner", ownerPay: { payKind: "rate_update", canRelease: false } });
    // Parked: a later run never routes it again.
    await runAgent(t.db, { now: new Date(NOW.getTime() + 60_000) });
    expect((await t.db.planItem.findUniqueOrThrow({ where: { id: item.id } })).payCode).toBe("owner:rate");
  });

  it("within the ceiling the agent pays it through the naira provider, one new naira order per run (Linq takes 10 a minute)", async () => {
    const DEPOSIT = `0x${"de".repeat(32)}`;
    const startOffRamp = vi.fn(async (p: { orderId: string; ngnKobo: bigint }) => ({ depositAddress: DEPOSIT, providerOrderId: `ord_${p.orderId}`, usdMicros: 50_000_000n, ngnKobo: p.ngnKobo, koboPerUsd: 160_000n }));
    fake.ramp = { name: "linq", chain: "sui", startOffRamp, quote: vi.fn(), startOnRamp: vi.fn(), accountName: vi.fn() };
    await t.db.payee.create({
      data: { id: "p_tolu", name: "Tolu", category: "staff", payout: JSON.stringify(naira), recurring: JSON.stringify({ amountUsd: (50n * M).toString(), amountNgn: "8000000", every: "week" }), trustedAt: new Date("2026-11-01T00:00:00Z"), addedAt: new Date("2026-11-01T00:00:00Z") },
    });
    const signed = { tzShifted: 840, orders: { p_ada: { kind: 0 as const, max: (50n * M).toString() }, p_kemi: { kind: 0 as const, max: "52500000", ngn: "8000000", koboPerUsd: "160000" }, p_tolu: { kind: 0 as const, max: "52500000", ngn: "8000000", koboPerUsd: "160000" } } };
    await saveSignedSuiState(t.db, signed);
    const kemi = await kemiWeek(50_000_000n);
    const tolu = await kemiWeek(50_000_000n, "2026-12-11", "p_tolu");
    await runAgent(t.db, { now: NOW });
    expect(startOffRamp).toHaveBeenCalledTimes(1);
    expect(startOffRamp.mock.calls[0][0]).toMatchObject({ orderId: `${kemi.id}:linq:058:0123456789:n8000000`, chain: "sui", exactNgn: true, ngnKobo: 8_000_000n });
    const paid = execute.mock.calls.find(([req]) => "recipient" in req && req.recipient === DEPOSIT)!;
    expect(paid[0]).toMatchObject({ amount: 50_000_000n, order: { person: "p_kemi", period: 2971 } });
    expect(await t.db.planItem.findUniqueOrThrow({ where: { id: kemi.id } })).toMatchObject({ payStatus: "sent", references: JSON.stringify(["digest2@900", `linq:ord_${kemi.id}:linq:058:0123456789:n8000000`]) });
    // Tolu waits a minute for the next run, with the same key: nothing asked of Linq, nothing tried.
    expect(await t.db.planItem.findUniqueOrThrow({ where: { id: tolu.id } })).toMatchObject({ payStatus: "planned", attempts: 0, retryAt: new Date(NOW.getTime() + 60_000) });
    expect(execute.mock.calls.some(([req]) => "recipient" in req && req.recipient === naira.address)).toBe(false);
    await runAgent(t.db, { now: new Date(NOW.getTime() + 60_000) });
    expect(startOffRamp).toHaveBeenCalledTimes(2);
    expect((await t.db.planItem.findUniqueOrThrow({ where: { id: tolu.id } })).payStatus).toBe("sent");
  });

  it("the agent's plan prices the payday in dollars at today's rate, with the rate on the line, and asks no exchange for a price", async () => {
    const noQuote = vi.fn<typeof quotePayout>(async () => ({ ok: false, reason: "not asked" }));
    const plan = await prepareAgentRun(t.db, new Date("2026-12-11T10:00:00Z"), "2026-12-11", noQuote, { nairaRate: async () => 165_500n });
    const line = plan!.items.find((i) => i.payeeId === "p_kemi")!;
    expect(line.amountUsd).toBe(48_340_000n);
    expect(line.quote).toMatchObject({ rate: "165500", ngnKobo: "8000000", amountIn: "48340000" });
    expect(noQuote.mock.calls.some(([, payout]) => payout.address === naira.address)).toBe(false);
    // No rate today: their pay waits for one (nothing saved for them in the agent's run).
    await t.db.planItem.deleteMany({ where: { payeeId: "p_kemi" } });
    const none = await prepareAgentRun(t.db, new Date("2026-12-11T10:00:00Z"), "2026-12-11", noQuote, { nairaRate: async () => Promise.reject(new Error("down")) });
    expect(none?.items.some((i) => i.payeeId === "p_kemi") ?? false).toBe(false);
  });
});
