import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { loadSampleBusiness } from "../demo-loader";
import { approvePlanItem, requestOneOffPayment, setFrozen, updatePayeeDetails } from "../owner-actions";
import { demoOwner } from "../owner";
import type { quotePayout } from "../quotes";
import { amountOutFor } from "../quotes";
import { addPracticeMoney } from "../funding";
import { getBusiness } from "../store";
import { createTestDb } from "../test-db";
import { runAgent } from "./engine";
import { comingUp, paydayNeed, soonNeed } from "./view";

// The agent on its own, in practice mode: it pays routine payments, hands
// exceptions to the owner, waits out problems and never pays twice.

const t = createTestDb();
afterAll(() => t.close());
const owner = demoOwner();

const fakeQuote: typeof quotePayout = async (_treasury, payout, amountUsd) => {
  const out = amountOutFor(amountUsd, payout.token);
  return {
    ok: true,
    quote: { amountIn: ((out * 101n) / 100n).toString(), minAmountIn: out.toString(), amountOut: out.toString(), withdrawFee: "0", timeEstimateSec: 10, at: new Date().toISOString() },
  };
};
const run = (now = new Date()) => runAgent(t.db, { now, dueBy: "payday", quote: fakeQuote });
const agentLog = () => t.db.auditEvent.findMany({ where: { actor: "agent" }, orderBy: { at: "asc" } });

// Practice wallet balance in the treasury's own units (the simulated account keeps them in AgentAccount.simBalances).
async function setBalanceUsd(db: typeof t.db, usd: bigint) {
  const b = await getBusiness(db);
  const tr = b!.rules.treasury;
  const units = (usd * 10n ** BigInt(tr.decimals)) / 1_000_000n;
  const acc = await db.agentAccount.findFirstOrThrow();
  const sims = JSON.parse(acc.simBalances) as Record<string, string>;
  await db.agentAccount.update({ where: { id: acc.id }, data: { simBalances: JSON.stringify({ ...sims, [tr.assetId]: units.toString() }) } });
}

beforeEach(async () => {
  await t.reset();
  await loadSampleBusiness(t.db);
}, 120_000);

describe("the agent on autopilot", () => {
  it("pays the routine payments due by payday on its own and says what it did", async () => {
    const r = await run();
    expect(r.newPayments).toBeGreaterThan(0);
    expect(r.sent).toBe(r.newPayments);
    const plan = await t.db.plan.findFirst({ include: { items: true } });
    expect(plan).toMatchObject({ status: "approved", approvedBy: "agent" });
    expect(plan!.items.every((i) => i.payStatus === "sent" && (i.kind === "fee" || i.dueKey))).toBe(true);
    // Each regular payment saves the week or month it was for.
    const wages = plan!.items.filter((i) => i.kind === "wages");
    expect(wages.length).toBeGreaterThan(0);
    expect(wages.every((i) => /^\d{4}-\d{2}(-\d{2})?$/.test(i.payPeriod ?? ""))).toBe(true);
    const log = (await agentLog()).map((e) => e.message);
    expect(log.some((m) => /payments? (is|are) due/.test(m))).toBe(true);
    expect(log.some((m) => m.startsWith("Started paying Bisi Adeyemi (head chef) $220.00 (Weekly pay)"))).toBe(true);
    expect(log.some((m) => m.startsWith("Sent Bisi Adeyemi"))).toBe(true);
  });

  it("running again pays nobody twice", async () => {
    await run();
    const again = await run();
    expect(again.newPayments).toBe(0);
    expect(again.attempted).toBe(0);
  });

  it("a payee you've never approved waits for your OK; once you OK it, the agent pays it", async () => {
    await t.db.payee.updateMany({ where: { name: "Bisi Adeyemi (head chef)" }, data: { trustedAt: null } });
    const r = await run();
    expect(r.needsOwner).toBe(1);
    const bisi = await t.db.planItem.findFirst({ where: { payeeName: "Bisi Adeyemi (head chef)" } });
    expect(bisi).toMatchObject({ payStatus: "planned", needsOwnTap: true });
    expect((await agentLog()).some((e) => e.kind === "needs_owner" && e.message.includes("Bisi"))).toBe(true);

    await approvePlanItem(t.db, owner, bisi!.id);
    const next = await run();
    expect(next.sent).toBe(1);
    expect(await t.db.payee.findFirst({ where: { name: "Bisi Adeyemi (head chef)" } })).toMatchObject({ trustedAt: expect.any(Date) });
  });

  it("paused: nothing goes out; back on: the agent picks the payments up again", async () => {
    await setFrozen(t.db, owner, true);
    const paused = await run();
    expect(paused.attempted).toBe(0);
    await setFrozen(t.db, owner, false);
    const back = await run();
    expect(back.sent).toBeGreaterThan(0);
  });

  it("not enough money: the payments wait, and go out by themselves once money arrives", async () => {
    const treasury = (await getBusiness(t.db))!.rules.treasury.assetId;
    await t.db.agentAccount.update({ where: { id: "main" }, data: { simBalances: JSON.stringify({ [treasury]: "1000000" }) } }); // $1
    const now = new Date();
    const short = await run(now);
    expect(short.sent).toBe(0);
    const waiting = await t.db.planItem.findMany({ where: { payStatus: "waiting" } });
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting.every((i) => i.payCode === "funds" && i.payReason?.includes("Waiting for money"))).toBe(true);

    // Still short a minute later: no new attempts, no noise.
    const quiet = await run(new Date(now.getTime() + 3 * 60_000));
    expect(quiet.attempted).toBe(0);

    await t.db.agentAccount.update({ where: { id: "main" }, data: { simBalances: JSON.stringify({ [treasury]: "6000000000" }) } }); // money arrives
    // Paid in the same run that notices the money, not on a later check.
    const paid = await run(new Date(now.getTime() + 3 * 60_000 + 1000));
    expect(paid.sent).toBe(waiting.length);
    expect((await agentLog()).some((e) => /Trying the \d+ payments that were waiting for money now/.test(e.message))).toBe(true);
  });

  it("warns before payday when the wallet is short, and says when money arrives", async () => {
    const treasury = (await getBusiness(t.db))!.rules.treasury.assetId;
    await t.db.agentAccount.update({ where: { id: "main" }, data: { simBalances: JSON.stringify({ [treasury]: "1000000" }) } }); // $1
    await t.db.business.update({ where: { id: "main" }, data: { rules: JSON.stringify({ ...(await getBusiness(t.db))!.rules, autopilot: false }) } });
    const wednesday = new Date("2026-11-11T09:00:00Z"); // payday is Friday 13 Nov, but last Friday (6 Nov) is still unpaid in this fresh test
    await runAgent(t.db, { now: wednesday, quote: fakeQuote });
    const warn = (await agentLog()).find((e) => e.kind === "needs_money");
    // The missed Friday is due now: the warning speaks of today, never of a date already past.
    expect(warn?.message).toMatch(/^Payments due by Fri 13 Nov need \$\d.* holds \$1\.00\. Please add \$/);
    expect(warn?.message).not.toMatch(/6 Nov/);

    await addPracticeMoney(t.db, "500");
    await runAgent(t.db, { now: wednesday, quote: fakeQuote });
    expect((await agentLog()).some((e) => e.kind === "money_in" && e.message.startsWith("Your Bursr wallet received $500.00"))).toBe(true);
  });

  it("changing someone's regular pay updates their payment that is still waiting", async () => {
    const treasury = (await getBusiness(t.db))!.rules.treasury.assetId;
    await t.db.agentAccount.update({ where: { id: "main" }, data: { simBalances: JSON.stringify({ [treasury]: "1000000" }) } }); // $1: everything waits
    await run();
    const bisi = (await t.db.payee.findFirst({ where: { name: "Bisi Adeyemi (head chef)" } }))!;
    const before = (await t.db.planItem.findFirst({ where: { payeeId: bisi.id, kind: "wages" } }))!;
    expect(before).toMatchObject({ payStatus: "waiting", amountUsd: "220000000" });
    await updatePayeeDetails(t.db, owner, bisi.id, { name: bisi.name, category: "staff", prices: [], recurring: { amountUsd: "250000000", every: "week" } });
    const after = (await t.db.planItem.findUnique({ where: { id: before.id } }))!;
    expect(after).toMatchObject({ amountUsd: "250000000", retryAt: null, attempts: before.attempts + 1 });
    await updatePayeeDetails(t.db, owner, bisi.id, { name: bisi.name, category: "staff", prices: [], recurring: null });
    expect((await t.db.planItem.findUnique({ where: { id: before.id } }))!.placement).toBe("removed");
  });

  it("doesn't pay before 08:00 on a payday, then pays", async () => {
    const friday0700 = new Date("2026-11-13T06:00:00Z"); // 07:00 in Lagos
    const before = await runAgent(t.db, { now: friday0700, quote: fakeQuote });
    const dueToday = await t.db.planItem.count({ where: { dueOn: "2026-11-13", kind: "wages" } });
    expect(dueToday).toBe(0);
    const after = await runAgent(t.db, { now: new Date("2026-11-13T07:05:00Z"), quote: fakeQuote }); // 08:05
    expect(await t.db.planItem.count({ where: { dueOn: "2026-11-13", kind: "wages" } })).toBeGreaterThan(0);
    expect(before.ran && after.ran).toBe(true);
    // And something due today actually went out after 08:00.
    expect(after.sent).toBeGreaterThan(0);
    expect(await t.db.planItem.count({ where: { dueOn: "2026-11-13", kind: "wages", payStatus: "sent" } })).toBeGreaterThan(0);
  });

  it("short on payday: pays whoever fits in full, longest-due first, holds the rest and says how much to add", async () => {
    const friday = new Date("2026-11-13T07:05:00Z"); // 08:05 in Lagos, payday
    await setBalanceUsd(t.db, 0n);
    await runAgent(t.db, { now: friday, quote: fakeQuote }); // creates the run; nothing fits
    // Only Bisi (older, a catch-up) and Amaka (due today, twice) are left to pay.
    await t.db.planItem.updateMany({ where: { NOT: { payeeName: { in: ["Bisi Adeyemi (head chef)", "Amaka Eze (cashier)"] } } }, data: { payStatus: "sent" } });
    const bisi = await t.db.planItem.findFirstOrThrow({ where: { payeeName: "Bisi Adeyemi (head chef)" } });
    await t.db.planItem.update({ where: { id: bisi.id }, data: { dueOn: "2026-11-06" } });
    const amaka = await t.db.planItem.findFirstOrThrow({ where: { payeeName: "Amaka Eze (cashier)" } });
    await t.db.planItem.create({ data: { ...amaka, id: undefined, dueKey: `${amaka.dueKey}:extra`, forWhat: "Extra shift" } });
    // $225: Bisi ($220 + the 1% exchange) fits; by name Amaka would come first, but Bisi has waited longer.
    await setBalanceUsd(t.db, 225_000_000n);
    await runAgent(t.db, { now: new Date(friday.getTime() + 3 * 60_000), quote: fakeQuote });
    expect(await t.db.planItem.findUniqueOrThrow({ where: { id: bisi.id } })).toMatchObject({ payStatus: "sent" });
    const amakas = await t.db.planItem.findMany({ where: { payeeName: "Amaka Eze (cashier)" } });
    expect(amakas).toHaveLength(2);
    expect(amakas.every((i) => i.payStatus === "waiting" && i.payCode === "funds")).toBe(true);
    const asked = (await agentLog()).map((e) => e.message).filter((m) => /^Your Bursr wallet is short/.test(m)).at(-1)!;
    // $240 owed + max(2% = $4.80, $1 x 2 cross-chain payments), less the $2.80 left after Bisi's $222.20 exchange.
    expect(asked).toMatch(/Add \$242\.00 to pay Amaka Eze \(cashier\)\. /);
    expect(asked.match(/Amaka/g)).toHaveLength(1);
  });

  // The simulated account can't model `alreadyHeld` (an exchange that already ran: pay.ts only checks it on the
  // agent-api backend), so this proves the engine's side of it: a row already under way skips the balance pre-check.
  it("a payment already under way (a transient wait) skips the balance pre-check and goes to payItem", async () => {
    const friday = new Date("2026-11-13T07:05:00Z");
    await setBalanceUsd(t.db, 0n);
    await runAgent(t.db, { now: friday, quote: fakeQuote });
    await t.db.planItem.updateMany({ where: { NOT: { payeeName: "Tunde Okafor (server)" } }, data: { payStatus: "sent" } });
    const tunde = await t.db.planItem.findFirstOrThrow({ where: { payeeName: "Tunde Okafor (server)" } });
    await t.db.planItem.update({ where: { id: tunde.id }, data: { payStatus: "waiting", payCode: "transient", attempts: 1, retryAt: null, payReason: "The send didn't go through." } });
    await setBalanceUsd(t.db, 50_000_000n); // less than Tunde's $110: an untried payment would wait for money
    const r = await runAgent(t.db, { now: new Date(friday.getTime() + 3 * 60_000), quote: fakeQuote });
    expect(r.attempted).toBe(1);
    expect((await agentLog()).some((e) => e.message.startsWith("Started again: paying Tunde Okafor (server)"))).toBe(true);
    expect((await t.db.planItem.findUniqueOrThrow({ where: { id: tunde.id } })).attempts).toBe(2); // payItem ran
  });

  it("a payment the wallet can't cover once fees are added waits for money, the 'add money' figure is the real shortfall, and isn't retried every 2 minutes", async () => {
    const friday = new Date("2026-11-13T07:05:00Z");
    await setBalanceUsd(t.db, 0n);
    await runAgent(t.db, { now: friday, quote: fakeQuote });
    await t.db.planItem.updateMany({ where: { kind: { not: "wages" } }, data: { payStatus: "sent" } });
    // Wages: Amaka $120, Bisi $220, Tunde $110 at face value, plus 1% each once exchanged.
    // $453.90: Amaka and Bisi cost $343.40, leaving $110.50 — enough for Tunde's $110 at face value, not his $111.10 exchange.
    await setBalanceUsd(t.db, 453_900_000n);
    const at = new Date(friday.getTime() + 3 * 60_000);
    await runAgent(t.db, { now: at, quote: fakeQuote });
    const tunde = await t.db.planItem.findFirstOrThrow({ where: { payeeName: "Tunde Okafor (server)" } }); // last by name
    expect(tunde).toMatchObject({ payStatus: "waiting", payCode: "funds" });
    expect((await agentLog()).some((e) => e.message.startsWith("Started paying Tunde Okafor (server)"))).toBe(true); // refused inside payItem
    expect(Math.abs(tunde.retryAt!.getTime() - (at.getTime() + 30 * 60_000))).toBeLessThan(60_000);
    const asked = (await agentLog()).map((e) => e.message).filter((m) => /^Your Bursr wallet is short/.test(m)).at(-1)!;
    // What his refused try really needed ($111.10 with the exchange), less the $110.50 the wallet holds.
    expect(asked).toMatch(/Add \$0\.60 to pay Tunde Okafor \(server\)\. /);
  });

  it("a top-up after a refusal wakes the held payment on the next run", async () => {
    const friday = new Date("2026-11-13T07:05:00Z");
    await setBalanceUsd(t.db, 0n);
    await runAgent(t.db, { now: friday, quote: fakeQuote });
    await t.db.planItem.updateMany({ where: { kind: { not: "wages" } }, data: { payStatus: "sent" } });
    await setBalanceUsd(t.db, 453_900_000n);
    const at = new Date(friday.getTime() + 3 * 60_000);
    await runAgent(t.db, { now: at, quote: fakeQuote });
    // The owner adds exactly the $0.60 asked for, on top of the $110.50 left after the run.
    await setBalanceUsd(t.db, 110_500_000n + 600_000n);
    const r = await runAgent(t.db, { now: new Date(at.getTime() + 60_000), quote: fakeQuote });
    expect(r.sent).toBe(1);
    expect(await t.db.planItem.findFirstOrThrow({ where: { payeeName: "Tunde Okafor (server)" } })).toMatchObject({ payStatus: "sent" });
    const said = (await agentLog()).map((e) => e.message);
    // Only real money in: the setup top-up and the owner's $1.70. The run's own payments never count as money in.
    expect(said.filter((m) => m.startsWith("Your Bursr wallet received"))).toEqual([
      "Your Bursr wallet received $453.90. It now holds $453.90.",
      "Your Bursr wallet received $0.60. It now holds $111.10.",
    ]);
  });

  it("a payment whose exchange costs more than the margin waits for a top-up (no retry every minute), and is asked for at its real cost", async () => {
    // An exchange that costs 5%, more than the 2% (or $1) margin the 'add money' figure allows for.
    const costlyQuote: typeof quotePayout = async (_treasury, payout, amountUsd) => {
      const out = amountOutFor(amountUsd, payout.token);
      return { ok: true, quote: { amountIn: ((out * 105n) / 100n).toString(), minAmountIn: out.toString(), amountOut: out.toString(), withdrawFee: "0", timeEstimateSec: 10, at: new Date().toISOString() } };
    };
    const friday = new Date("2026-11-13T07:05:00Z");
    await setBalanceUsd(t.db, 0n);
    await runAgent(t.db, { now: friday, quote: costlyQuote });
    await t.db.planItem.updateMany({ where: { NOT: { payeeName: "Tunde Okafor (server)" } }, data: { payStatus: "sent" } });
    // $113: covers Tunde's $110 plus the $2.20 margin, but not his $115.50 exchange.
    await setBalanceUsd(t.db, 113_000_000n);
    const at = new Date(friday.getTime() + 3 * 60_000);
    const first = await runAgent(t.db, { now: at, quote: costlyQuote });
    expect(first.attempted).toBe(1);
    const tunde = await t.db.planItem.findFirstOrThrow({ where: { payeeName: "Tunde Okafor (server)" } });
    expect(tunde).toMatchObject({ payStatus: "waiting", payCode: "funds" });
    expect(Math.abs(tunde.retryAt!.getTime() - (at.getTime() + 30 * 60_000))).toBeLessThan(60_000);
    const again = await runAgent(t.db, { now: new Date(at.getTime() + 60_000), quote: costlyQuote });
    expect(again.attempted).toBe(0);
    // The figure comes from what his try really needed ($115.50), not his $110 plus the margin: always enough.
    const asked = (await agentLog()).map((e) => e.message).filter((m) => /^Your Bursr wallet is short/.test(m)).at(-1);
    expect(asked).toMatch(/Add \$2\.50 to pay Tunde Okafor \(server\)\. /);
    // Adding exactly that gets him paid on the next run.
    await setBalanceUsd(t.db, 113_000_000n + 2_500_000n);
    const paid = await runAgent(t.db, { now: new Date(at.getTime() + 2 * 60_000), quote: costlyQuote });
    expect(paid.sent).toBe(1);
    expect(await t.db.planItem.findFirstOrThrow({ where: { payeeName: "Tunde Okafor (server)" } })).toMatchObject({ payStatus: "sent" });
  });

  it("the Wallet page's figure covers everything due by the coming payday; the agent's 2-day check covers the next 2 days", async () => {
    const monday = new Date("2026-11-09T09:00:00Z");
    const week = (await paydayNeed(t.db, 0n, monday))!;
    const soon = (await soonNeed(t.db, 0n, monday))!;
    expect(week.payday).toBe("2026-11-13");
    expect(week.due).toBeGreaterThanOrEqual(soon.due + 450_000_000n); // includes Friday's $450 of wages
    expect(soon.payday).toBe("2026-11-09"); // last Friday's missed pay is due today, not "Fri 6 Nov"
    expect(soon.short).toBe(soon.due);
  });

  it("Coming up agrees with the plan after a payday change: no catch-up before the last pay, no week paid twice", async () => {
    const bisi = await t.db.payee.findFirstOrThrow({ where: { name: "Bisi Adeyemi (head chef)" } });
    const plan = await t.db.plan.create({ data: { status: "approved", approvedAt: new Date(), approvedBy: "agent", capLeftUsd: "0" } });
    await t.db.planItem.create({
      data: { planId: plan.id, kind: "wages", payeeId: bisi.id, payeeName: bisi.name, forWhat: "Weekly pay", amountUsd: "220000000", payout: bisi.payout, placement: "in", payStatus: "sent", dueKey: `${bisi.id}@2026-11-16`, dueOn: "2026-11-16" },
    });
    // Paid Monday 16 Nov (the payday was Monday); on Tuesday the business moves its weekly payday back to Friday (the sample's).
    const upcoming = (await comingUp(t.db, new Date("2026-11-17T10:00:00Z"))).filter((u) => u.payeeName === bisi.name).map((u) => u.dueOn);
    expect(upcoming).toEqual(["2026-11-27"]); // not Fri 13 Nov (before the last pay), not Fri 20 Nov (that week is paid)
  });

  it("never pays twice for the same pay date, even if two approved items somehow share a dueKey", async () => {
    const p = await t.db.payee.findFirstOrThrow({ where: { removedAt: null } });
    const dueKey = `${p.id}@2026-11-13`;
    const plan = await t.db.plan.create({ data: { status: "approved", approvedAt: new Date(), approvedBy: "agent", capLeftUsd: "0" } });
    for (let i = 0; i < 2; i++) {
      await t.db.planItem.create({
        data: {
          planId: plan.id,
          kind: "wages",
          payeeId: p.id,
          payeeName: p.name,
          forWhat: "Weekly pay",
          amountUsd: "1000000",
          payout: p.payout,
          placement: "in",
          payStatus: "planned",
          dueKey,
          dueOn: "2026-11-13",
        },
      });
    }
    await run(new Date("2026-11-13T09:00:00Z"));
    const items = await t.db.planItem.findMany({ where: { dueKey }, orderBy: { id: "asc" } });
    expect(items).toHaveLength(2);
    expect(items.filter((i) => i.placement === "in" && ["sent", "delivered"].includes(i.payStatus))).toHaveLength(1);
    const held = items.filter((i) => i.placement === "held");
    expect(held).toHaveLength(1);
    expect(held[0].reason).toBe("Already paid for this payday");
  });

  it("a twin whose first item is still waiting (not sent) is held as 'Already being paid for this payday'", async () => {
    const p = await t.db.payee.findFirstOrThrow({ where: { removedAt: null } });
    const dueKey = `${p.id}@2026-11-13`;
    const plan = await t.db.plan.create({ data: { status: "approved", approvedAt: new Date(), approvedBy: "agent", capLeftUsd: "0" } });
    for (const needsOwnTap of [true, false]) {
      await t.db.planItem.create({
        data: { planId: plan.id, kind: "wages", payeeId: p.id, payeeName: p.name, forWhat: "Weekly pay", amountUsd: "1000000", payout: p.payout, placement: "in", payStatus: "planned", needsOwnTap, dueKey, dueOn: "2026-11-13" },
      });
    }
    await run(new Date("2026-11-13T09:00:00Z"));
    const items = await t.db.planItem.findMany({ where: { dueKey }, orderBy: { id: "asc" } });
    expect(items[0]).toMatchObject({ placement: "in", payStatus: "planned" }); // waits for the owner's OK
    expect(items[1]).toMatchObject({ placement: "held", reason: "Already being paid for this payday" });
  });

  it("never takes anyone off the list after paying them", async () => {
    const p = await t.db.payee.findFirstOrThrow({ where: { removedAt: null } });
    await t.db.payee.update({ where: { id: p.id }, data: { oneTime: true, recurring: "null" } });
    await requestOneOffPayment(t.db, owner, { payeeId: p.id, amountUsd: 1_000_000n, note: "Job" });
    await run();
    await run(new Date(Date.now() + 60_000));
    expect((await t.db.payee.findUniqueOrThrow({ where: { id: p.id } })).removedAt).toBeNull();
  });
});
