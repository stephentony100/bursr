import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { agentAccount, type AgentAccount } from "./agent-account";
import { loadSampleBusiness } from "./demo-loader";
import { approvePlan, approvePlanItem, changePayout, removePlanItem, setFrozen } from "./owner-actions";
import { demoOwner } from "./owner";
import { advanceSimulatedPayments, payApprovedPlan } from "./pay";
import { getPlan, prepareWeeklyPlan } from "./plans";
import type { quotePayout } from "./quotes";
import { amountOutFor } from "./quotes";
import { getBusiness } from "./store";
import { demoTronAddress } from "./demo-addresses";
import { createTestDb } from "./test-db";

// PRD §9 in practice mode: the week's plan, one-tap approval, payments through
// the agent account, and the account's own limits holding.

const t = createTestDb();
afterAll(() => t.close());
const owner = demoOwner();

/** Stand-in for 1Click dry quotes: 1% fee on top, so swaps cost a bit more than they deliver. */
const fakeQuote: typeof quotePayout = async (_treasury, payout, amountUsd) => {
  const out = amountOutFor(amountUsd, payout.token);
  return {
    ok: true,
    quote: { amountIn: ((out * 101n) / 100n).toString(), minAmountIn: out.toString(), amountOut: out.toString(), withdrawFee: "0", timeEstimateSec: 10, at: new Date().toISOString() },
  };
};

beforeEach(async () => {
  await t.reset();
  await loadSampleBusiness(t.db);
}, 120_000);

const M = 1_000_000n;

describe("weekly plan → approval → payment (practice mode)", () => {
  it("the sample week: 3 staff + 2 suppliers + Bursr's fee in the plan, 4 held with reasons, under the cap", async () => {
    const plan = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    const fee = plan.items.find((i) => i.kind === "fee")!;
    expect(fee.amountUsd).toBe(3_290_000n); // 0.5% of $658.00
    expect(fee.forWhat).toBe("Bursr fee (0.5% of $658.00)");
    const inPlan = plan.items.filter((i) => i.placement === "in" && i.kind !== "fee");
    expect(inPlan.map((i) => i.payeeName).sort()).toEqual(
      ["Amaka Eze (cashier)", "Bisi Adeyemi (head chef)", "Ikeja Gas & Charcoal", "Mama Put Farms Ltd", "Tunde Okafor (server)"].sort(),
    );
    expect(inPlan.every((i) => !i.needsOwnTap && i.quote)).toBe(true);
    expect(inPlan.reduce((a, i) => a + i.amountUsd, 0n)).toBe(658n * M); // 220+110+120 wages, 118+90 invoices
    const held = plan.items.filter((i) => i.placement === "held");
    expect(held).toHaveLength(4);
    expect(held.every((i) => i.reason && i.reason.length > 10)).toBe(true);
  });

  it("one tap approves the plan; every payment goes through the account and is delivered", async () => {
    const plan = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    await approvePlan(t.db, owner, plan.id);
    const account = await agentAccount(t.db);
    const before = (await account.status()).balances;
    await payApprovedPlan(t.db, account, plan.id, fakeQuote);

    const paid = (await getPlan(t.db, plan.id))!.items.filter((i) => i.placement === "in");
    expect(paid.every((i) => i.payStatus === "sent" && i.references.length > 0)).toBe(true);
    const status = await account.status();
    expect(status.spentThisWeekUsd).toBe(661_290_000n); // $658.00 + $3.29 fee
    const treasury = (await getBusiness(t.db))!.rules.treasury.assetId;
    expect(before[treasury] - status.balances[treasury]).toBeGreaterThan(658n * M); // swaps cost a little more

    await advanceSimulatedPayments(t.db, new Date(Date.now() + 60_000));
    const after = (await getPlan(t.db, plan.id))!;
    expect(after.items.filter((i) => i.placement === "in").every((i) => i.payStatus === "delivered")).toBe(true);
    expect(after.status).toBe("done");
  });

  it("paying again never pays twice (idempotency)", async () => {
    const plan = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    await approvePlan(t.db, owner, plan.id);
    const account = await agentAccount(t.db);
    await payApprovedPlan(t.db, account, plan.id, fakeQuote);
    await t.db.planItem.updateMany({ where: { planId: plan.id, placement: "in" }, data: { payStatus: "planned" } }); // simulate a crash before status was saved
    await payApprovedPlan(t.db, account, plan.id, fakeQuote);
    expect((await account.status()).spentThisWeekUsd).toBe(661_290_000n);
  });

  it("paid invoices and wages do not come back in the next plan", async () => {
    const plan = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    await approvePlan(t.db, owner, plan.id);
    await payApprovedPlan(t.db, await agentAccount(t.db), plan.id, fakeQuote);
    const next = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    expect(next.items.filter((i) => i.placement === "in")).toHaveLength(0);
  });

  it("a payment that needs its own tap blocks plan approval until tapped or removed", async () => {
    await t.db.payee.updateMany({ where: { name: "Ikeja Gas & Charcoal" }, data: { trustedAt: null } }); // never approved a payment to them
    const plan = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    const ikeja = plan.items.find((i) => i.payeeName === "Ikeja Gas & Charcoal")!;
    expect(ikeja.needsOwnTap).toBe(true);
    await expect(approvePlan(t.db, owner, plan.id)).rejects.toThrow(/First give your own OK/);
    await approvePlanItem(t.db, owner, ikeja.id);
    await approvePlan(t.db, owner, plan.id);
    expect((await getPlan(t.db, plan.id))!.status).toBe("approved");
  });

  it("a removed item is not paid", async () => {
    const plan = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    const tunde = plan.items.find((i) => i.payeeName.startsWith("Tunde"))!;
    await removePlanItem(t.db, owner, tunde.id);
    await approvePlan(t.db, owner, plan.id);
    await payApprovedPlan(t.db, await agentAccount(t.db), plan.id, fakeQuote);
    expect((await getPlan(t.db, plan.id))!.items.find((i) => i.id === tunde.id)!.payStatus).toBe("planned");
    expect((await (await agentAccount(t.db)).status()).spentThisWeekUsd).toBe(550_740_000n); // $548.00 + $2.74 fee
  });

  it("re-checked at payment time: frozen after approval → the account refuses, nothing moves, the agent waits", async () => {
    const plan = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    await approvePlan(t.db, owner, plan.id);
    await setFrozen(t.db, owner, true);
    await payApprovedPlan(t.db, await agentAccount(t.db), plan.id, fakeQuote);
    const items = (await getPlan(t.db, plan.id))!.items.filter((i) => i.placement === "in");
    expect(items.every((i) => i.payStatus === "waiting" && i.payReason?.startsWith("Payments are paused") && i.retryAt)).toBe(true);
    expect((await (await agentAccount(t.db)).status()).spentThisWeekUsd).toBe(0n);
  });

  it("re-checked at payment time: payout changed after approval → not paid", { timeout: 30_000 }, async () => {
    const plan = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    await approvePlan(t.db, owner, plan.id);
    const tunde = plan.items.find((i) => i.payeeName.startsWith("Tunde"))!;
    // Paid before, so a change of address puts him on the safety hold.
    await t.db.planItem.create({
      data: { plan: { create: { capLeftUsd: "0", status: "done" } }, kind: "wages", payeeId: tunde.payeeId, payeeName: "Tunde", forWhat: "Weekly pay", amountUsd: "1", payout: "{}", placement: "in", payStatus: "delivered" },
    });
    await changePayout(t.db, owner, tunde.payeeId, { ...tunde.payout!, address: demoTronAddress("tunde-new") });
    await payApprovedPlan(t.db, await agentAccount(t.db), plan.id, fakeQuote);
    const after = (await getPlan(t.db, plan.id))!.items.find((i) => i.id === tunde.id)!;
    expect(after.payStatus).toBe("failed");
    expect(after.payReason).toContain("payment details changed after this payment was set up");
  });

  it("a failed price quote is retried once; if it still fails, the reason is kept and payment still works", async () => {
    let calls = 0;
    const flaky: typeof quotePayout = async (...args) => (++calls === 1 ? { ok: false, reason: "No price quote: 503" } : fakeQuote(...args));
    const once = await prepareWeeklyPlan(t.db, new Date(), flaky);
    expect(once.items.filter((i) => i.placement === "in").every((i) => i.quote)).toBe(true);

    const down: typeof quotePayout = async () => ({ ok: false, reason: "No price quote: 1Click unreachable" });
    const plan = await prepareWeeklyPlan(t.db, new Date(), down);
    const inPlan = plan.items.filter((i) => i.placement === "in");
    expect(inPlan.every((i) => i.quote === null && i.quoteError === "No price quote: 1Click unreachable")).toBe(true);
    await approvePlan(t.db, owner, plan.id);
    await payApprovedPlan(t.db, await agentAccount(t.db), plan.id, fakeQuote); // priced again at payment time
    expect((await getPlan(t.db, plan.id))!.items.filter((i) => i.placement === "in").every((i) => i.payStatus === "sent")).toBe(true);
  }, 30_000);

  it("a missed price at payment time is asked again at once, then retried within a minute in plain words", async () => {
    const plan = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    await approvePlan(t.db, owner, plan.id);
    const down: typeof quotePayout = async () => ({ ok: false, reason: "No price quote: fetch failed" });
    const now = Date.now();
    await payApprovedPlan(t.db, await agentAccount(t.db), plan.id, down);
    const crossChain = (await getPlan(t.db, plan.id))!.items.filter((i) => i.placement === "in" && i.payout?.token.chain !== "near");
    expect(crossChain.length).toBeGreaterThan(0);
    for (const i of crossChain) {
      expect(i.payStatus).toBe("waiting");
      expect(i.payReason).toMatch(/^I couldn't get a price for this payment/);
      expect(i.retryAt!.getTime() - now).toBeLessThanOrEqual(60_000);
    }

    await t.reset();
    await loadSampleBusiness(t.db);
    let calls = 0;
    const once: typeof quotePayout = async (...args) => (++calls % 2 === 1 ? { ok: false, reason: "No price quote: fetch failed" } : fakeQuote(...args));
    const plan2 = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    await approvePlan(t.db, owner, plan2.id);
    await payApprovedPlan(t.db, await agentAccount(t.db), plan2.id, once);
    const items = (await getPlan(t.db, plan2.id))!.items.filter((i) => i.placement === "in");
    expect(items.every((i) => i.payStatus !== "waiting" && i.payStatus !== "failed")).toBe(true);
  }, 30_000);

  it("a refusal that says when it can go through (Sui's daily fee allowance) waits until then, without using up a try", async () => {
    const plan = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    await approvePlan(t.db, owner, plan.id);
    const real = await agentAccount(t.db);
    const tomorrow = new Date(Date.now() + 12 * 60 * 60 * 1000);
    const message = "Bursr's daily network-fee allowance for your wallet is used up. Payments continue tomorrow.";
    const account: AgentAccount = {
      backend: real.backend,
      status: () => real.status(),
      preview: (req) => real.preview(req),
      outcome: (id) => real.outcome(id),
      execute: async () => ({ status: "refused", refusal: { code: "network_fee_allowance_used_up", layer: "request", message, retryAt: tomorrow } }),
    };
    await payApprovedPlan(t.db, account, plan.id, fakeQuote);
    const items = (await getPlan(t.db, plan.id))!.items.filter((i) => i.placement === "in");
    expect(items.length).toBeGreaterThan(0);
    for (const i of items) {
      expect(i.payStatus).toBe("waiting");
      expect(i.payReason).toBe(message);
      expect(i.retryAt).toEqual(tomorrow);
    }
    // Nothing was sent, and no try was used up: tomorrow's try replays the same keys.
    const rows = await t.db.planItem.findMany({ where: { planId: plan.id, placement: "in" }, select: { attempts: true } });
    expect(rows.every((r) => r.attempts === 0)).toBe(true);
  });

  it("a refusal that may have come before the used-key check (Sui: paused) keeps its key, so a replay can't pay twice", async () => {
    const plan = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    await approvePlan(t.db, owner, plan.id);
    const real = await agentAccount(t.db);
    const keys: string[] = [];
    const pausedAccount = (keepKey: boolean): AgentAccount => ({
      backend: real.backend,
      status: () => real.status(),
      preview: (req) => real.preview(req),
      outcome: (id) => real.outcome(id),
      execute: async (_req, key) => {
        keys.push(key);
        const refusal = { code: "wallet_frozen" as const, layer: "policy" as const, message: "Payments are paused." };
        return { status: "refused", refusal: keepKey ? { ...refusal, keepKey: true } : refusal };
      },
    });
    const item = plan.items.find((i) => i.placement === "in")!;
    const only = { where: { id: item.id } };
    const onlyThis = async (account: AgentAccount) => {
      await t.db.planItem.updateMany({ where: { planId: plan.id, NOT: { id: item.id } }, data: { payStatus: "delivered" } });
      await payApprovedPlan(t.db, account, plan.id, fakeQuote);
    };

    await onlyThis(pausedAccount(true));
    expect((await t.db.planItem.findUnique(only))!).toMatchObject({ payStatus: "waiting", attempts: 0 });
    await t.db.planItem.update({ ...only, data: { payStatus: "planned" } });
    await onlyThis(pausedAccount(true));
    expect((await t.db.planItem.findUnique(only))!.attempts).toBe(0);
    expect(keys.length).toBe(2);
    expect(keys[1]).toBe(keys[0]); // the same key replayed

    // Without keepKey (NEAR, Stellar, practice mode), paused counts as a try, as before.
    await t.db.planItem.update({ ...only, data: { payStatus: "planned" } });
    await onlyThis(pausedAccount(false));
    expect((await t.db.planItem.findUnique(only))!.attempts).toBe(1);
  });

  it("the agent cannot approve: approval needs the owner's session", async () => {
    const plan = await prepareWeeklyPlan(t.db, new Date(), fakeQuote);
    await expect(approvePlan(t.db, {} as never, plan.id)).rejects.toThrow(/Only the owner/);
    await expect(payApprovedPlan(t.db, await agentAccount(t.db), plan.id, fakeQuote)).rejects.toThrow(/Only an approved plan/);
  });
});
