import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Payout } from "./domain";
import { telegramOwnerSession } from "./owner";
import { adminStats } from "./admin";
import { needsYou } from "./agent/view";
import { letAgentTryAgain, markPaidOutside, NotOwnerError, skipOwnerPayment } from "./owner-actions";
import { dueKeyTaken, handledDueKeys, handledInvoiceIds } from "./plans";
import { paymentStatus } from "./payment-status";
import { statementCsv, statementLines } from "./statement";
import { monthFacts, plainSummary } from "./summary";
import { suiUsdcToken } from "./sui-network";
import { saveSignedSuiState } from "./sui-state";
import { createTestDb } from "./test-db";
import { rules } from "./test-fixtures";

// Sui edition: what the owner can do with a payment the agent handed them
// (lib/sui-route.ts "owner:<kind>") besides paying it: say it was paid another
// way, skip it this time, or let the agent try again once it can.

const t = createTestDb();
afterAll(() => t.close());

const USDC = suiUsdcToken();
const M = 1_000_000n;
const ADA = `0x${"a1".repeat(32)}`;
const CY = `0x${"c3".repeat(32)}`;
const OWNER = `0x${"0e".repeat(32)}`;
const owner = telegramOwnerSession(`sui:${OWNER}`);
const stranger = telegramOwnerSession(`sui:0x${"99".repeat(32)}`);
const NOW = new Date("2026-12-09T10:00:00Z");
const sui = (address: string): Payout => ({ token: USDC, address, memo: null });
const signedList = (addresses: string[]) => JSON.stringify({ frozen: false, destinations: { mode: "only", list: addresses.map((address) => ({ action: "withdraw", chain: "sui", address, memo: null })) } });

let planId: string;
beforeEach(async () => {
  await t.reset();
  await t.db.business.create({ data: { id: "main", name: "Stak", ownerAccountId: owner.accountId, rules: JSON.stringify(rules({ treasury: USDC, payoutTokens: [USDC], timeZone: "UTC" })) } });
  const trusted = new Date("2026-11-01T00:00:00Z");
  await t.db.payee.create({ data: { id: "p_cy", name: "Cy", category: "supplier", payout: JSON.stringify(sui(CY)), trustedAt: trusted, addedAt: trusted } });
  await t.db.payee.create({
    data: { id: "p_ada", name: "Ada", category: "staff", payout: JSON.stringify(sui(ADA)), recurring: JSON.stringify({ amountUsd: (50n * M).toString(), every: "week" }), trustedAt: trusted, addedAt: trusted },
  });
  await t.db.agentAccount.create({ data: { backend: "sui", agentId: `0x${"5a".repeat(32)}`, policy: signedList([]) } });
  await saveSignedSuiState(t.db, { tzShifted: 840, orders: { p_ada: { kind: 0, max: (50n * M).toString() } } });
  planId = (await t.db.plan.create({ data: { capLeftUsd: "0", status: "approved" } })).id;
});

const parkedCy = () =>
  t.db.planItem.create({
    data: {
      planId,
      kind: "one_off",
      payeeId: "p_cy",
      payeeName: "Cy",
      forWhat: "Cleaning",
      amountUsd: (10n * M).toString(),
      payout: JSON.stringify(sui(CY)),
      placement: "in",
      dueKey: "oneoff:cy",
      payStatus: "waiting",
      payCode: "owner:unlisted",
      payReason: "Cy isn't on your wallet's approved list yet, so the agent can't pay this. Pay it yourself.",
    },
  });
const parkedAdaPast = () =>
  t.db.planItem.create({
    data: {
      planId,
      kind: "wages",
      payeeId: "p_ada",
      payeeName: "Ada",
      forWhat: "Weekly pay",
      amountUsd: (50n * M).toString(),
      payout: JSON.stringify(sui(ADA)),
      placement: "in",
      dueKey: "p_ada@2026-12-04",
      payPeriod: "2026-11-30",
      payStatus: "waiting",
      payCode: "owner:past",
      payReason: "This week has passed, so the agent can't pay it. Pay it yourself.",
    },
  });
const row = (id: string) => t.db.planItem.findUniqueOrThrow({ where: { id } });

describe("a payment handed to the owner, Sui edition", () => {
  it("'I paid this another way': marked paid outside Bursr, so it is never paid again", async () => {
    const item = await parkedAdaPast();
    await markPaidOutside(t.db, owner, item.id, NOW);
    expect(await row(item.id)).toMatchObject({ payStatus: "delivered", payReason: "Paid outside Bursr", payCode: "owner_outside", retryAt: null, sentAt: NOW, references: "[]" });
    expect(await t.db.auditEvent.findFirst({ where: { kind: "owner_paid_outside" } })).toMatchObject({ actor: owner.accountId, message: "You paid Ada $50.00 (Weekly pay) outside Bursr." });
    // Its pay date is handled: the agent never plans it again.
    expect((await handledDueKeys(t.db)).has("p_ada@2026-12-04")).toBe(true);
    await expect(markPaidOutside(t.db, owner, item.id, NOW)).rejects.toThrow(/isn't waiting for you/);
  });

  it("'Not this time' on regular pay: that week is skipped for good, so it doesn't come back", async () => {
    const item = await parkedAdaPast();
    expect(await skipOwnerPayment(t.db, owner, item.id, NOW)).toBe("week");
    expect(await row(item.id)).toMatchObject({ placement: "removed", payCode: "owner_skipped", reason: "You chose not to pay this one.", retryAt: null });
    expect(await t.db.auditEvent.findFirst({ where: { kind: "plan_item_removed" } })).toMatchObject({ message: "You chose not to pay Ada (Weekly pay) this time." });
    const muchLater = new Date("2027-06-01T00:00:00Z");
    expect((await handledDueKeys(t.db, muchLater)).has("p_ada@2026-12-04")).toBe(true);
    expect(await dueKeyTaken(t.db, "p_ada@2026-12-04", muchLater)).toBe(true);
  });

  it("'Not this time' on monthly pay says month", async () => {
    const item = await parkedAdaPast();
    await t.db.planItem.update({ where: { id: item.id }, data: { payPeriod: "2026-11" } });
    expect(await skipOwnerPayment(t.db, owner, item.id, NOW)).toBe("month");
  });

  it("'Not this time' on an invoice: it stays unpaid, and the next payday plans it again", async () => {
    const invoice = await t.db.invoice.create({
      data: { fileName: "inv.pdf", mediaType: "application/pdf", fileHash: "h1", file: Buffer.from("x"), readBy: "test", supplierName: "Cy", invoiceNumber: "7", totalUsd: (10n * M).toString(), payeeId: "p_cy", status: "ready" },
    });
    const item = await t.db.planItem.create({
      data: {
        planId,
        kind: "invoice",
        invoiceId: invoice.id,
        payeeId: "p_cy",
        payeeName: "Cy",
        forWhat: "Invoice #7",
        amountUsd: (10n * M).toString(),
        payout: JSON.stringify(sui(CY)),
        placement: "in",
        dueKey: `inv:${invoice.id}`,
        payStatus: "waiting",
        payCode: "owner:unlisted",
        payReason: "Cy isn't on your wallet's approved list yet.",
      },
    });
    expect(await skipOwnerPayment(t.db, owner, item.id, NOW)).toBe("invoice");
    // Friday 11 Dec is the next payday (Wednesday 9 Dec now).
    const payday = new Date("2026-12-11T00:00:00Z");
    expect(await row(item.id)).toMatchObject({ placement: "removed", payCode: "owner_skipped", retryAt: payday });
    // The invoice itself is still unpaid (ready), never dropped.
    expect((await t.db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe("ready");
    // Until the payday it counts as handled; from then on the plan picks it up again.
    expect((await handledInvoiceIds(t.db, NOW)).has(invoice.id)).toBe(true);
    expect((await handledDueKeys(t.db, NOW)).has(`inv:${invoice.id}`)).toBe(true);
    expect((await handledInvoiceIds(t.db, payday)).has(invoice.id)).toBe(false);
    expect((await handledDueKeys(t.db, payday)).has(`inv:${invoice.id}`)).toBe(false);
    expect(await dueKeyTaken(t.db, `inv:${invoice.id}`, payday)).toBe(false);
  });

  it("'Not this time' on a one-off: it waits, out of 'Needs you', and comes back there on the next payday", async () => {
    const item = await parkedCy();
    expect(await skipOwnerPayment(t.db, owner, item.id, NOW)).toBe("one_off");
    const payday = new Date("2026-12-11T00:00:00Z");
    expect(await row(item.id)).toMatchObject({ placement: "in", payStatus: "waiting", payCode: "owner:unlisted", retryAt: payday });
    expect((await needsYou(t.db, NOW)).map((n) => n.itemId)).not.toContain(item.id);
    expect((await needsYou(t.db, payday)).map((n) => n.itemId)).toContain(item.id);
  });

  it("'the next payday' is the business's own midnight, not UTC's", async () => {
    const b = await t.db.business.findUniqueOrThrow({ where: { id: "main" } });
    await t.db.business.update({ where: { id: "main" }, data: { rules: JSON.stringify({ ...JSON.parse(b.rules), timeZone: "Africa/Lagos" }) } });
    const item = await parkedCy();
    await skipOwnerPayment(t.db, owner, item.id, NOW);
    // Midnight starting Friday 11 Dec in Lagos (UTC+1) is 23:00 UTC on Thursday.
    expect((await row(item.id)).retryAt).toEqual(new Date("2026-12-10T23:00:00Z"));
  });

  it("the chat card's words: paid outside Bursr, and waiting for the owner's approval", async () => {
    const outside = await parkedAdaPast();
    await markPaidOutside(t.db, owner, outside.id, NOW);
    expect(await paymentStatus(t.db, outside.id)).toEqual({ status: "paid", text: "Marked as paid outside Bursr.", receipt: null });
    const cy = await parkedCy();
    await t.db.planItem.update({ where: { id: cy.id }, data: { payStatus: "paying", payCode: "owner_paying:unlisted|c1|" } });
    expect(await paymentStatus(t.db, cy.id)).toEqual({ status: "waiting", text: "Waiting for your approval.", receipt: null });
    await t.db.planItem.update({ where: { id: cy.id }, data: { references: JSON.stringify(["d@1"]) } });
    expect((await paymentStatus(t.db, cy.id)).status).toBe("sending");
  });

  it("paid outside Bursr: shown in Records as such, but not in the statement, the month's 'Bursr paid' or admin totals", async () => {
    const outside = await parkedAdaPast();
    await markPaidOutside(t.db, owner, outside.id, NOW);
    const bursr = await parkedCy();
    await t.db.planItem.update({ where: { id: bursr.id }, data: { payStatus: "delivered", payCode: null, sentAt: NOW, references: JSON.stringify(["tx:abc"]) } });
    await t.db.plan.update({ where: { id: planId }, data: { approvedAt: NOW, approvedBy: "agent" } });

    const lines = await statementLines(t.db);
    expect(lines.find((l) => l.payee === "Ada")).toMatchObject({ status: "Paid outside Bursr", outside: true });
    expect(lines.find((l) => l.payee === "Cy")).toMatchObject({ status: "Paid", outside: false });
    const csv = statementCsv(lines);
    expect(csv).toContain("Cy");
    expect(csv).not.toContain("Ada");

    const facts = await monthFacts(t.db, NOW);
    expect(facts).toMatchObject({ paidUsd: 10n * M, payments: 1, failedPayments: 0 });
    expect(plainSummary(facts)).toContain("Bursr paid $10.00 in 1 payment");

    const stats = await adminStats(t.db, NOW);
    expect(stats.payments.all).toEqual({ count: 1, usdMicros: 10n * M });
    expect(stats.people.paid).toBe(1);
    expect(stats.recent.map((r) => r.what)).toEqual(["Paid Cy: Cleaning"]);
  });

  it("'Let the agent try again': only once the wallet lets the agent pay it", async () => {
    const item = await parkedCy();
    await expect(letAgentTryAgain(t.db, owner, item.id, NOW)).rejects.toThrow("The agent still can't pay this. Cy isn't on your wallet's approved list yet, so the agent can't pay this. Pay it yourself.");
    expect((await row(item.id)).payCode).toBe("owner:unlisted");
    // The owner confirmed Cy onto the wallet's list.
    await t.db.agentAccount.update({ where: { id: "main" }, data: { policy: signedList([CY]) } });
    await letAgentTryAgain(t.db, owner, item.id, NOW);
    expect(await row(item.id)).toMatchObject({ payStatus: "planned", payCode: null, payReason: null, retryAt: null });
    expect(await t.db.auditEvent.count({ where: { kind: "plan_item_approved" } })).toBe(1);
  });

  it("a week that has passed can't be handed back to the agent", async () => {
    const item = await parkedAdaPast();
    await expect(letAgentTryAgain(t.db, owner, item.id, NOW)).rejects.toThrow(/has passed/);
    expect((await row(item.id)).payCode).toBe("owner:past");
  });

  it("none of them works for someone who isn't the owner", async () => {
    const item = await parkedCy();
    await expect(markPaidOutside(t.db, stranger, item.id)).rejects.toThrow(NotOwnerError);
    await expect(skipOwnerPayment(t.db, stranger, item.id)).rejects.toThrow(NotOwnerError);
    await expect(letAgentTryAgain(t.db, stranger, item.id)).rejects.toThrow(NotOwnerError);
    expect(await row(item.id)).toMatchObject({ placement: "in", payStatus: "waiting", payCode: "owner:unlisted" });
  });

  it("none of them works while the owner is paying it, or on a payment not handed to the owner", async () => {
    const item = await parkedCy();
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "paying", payCode: "owner_paying:unlisted" } });
    for (const action of [markPaidOutside, skipOwnerPayment, letAgentTryAgain]) await expect(action(t.db, owner, item.id)).rejects.toThrow(/being paid from your Bursr wallet/);
    await t.db.planItem.update({ where: { id: item.id }, data: { payStatus: "waiting", payCode: "funds" } });
    for (const action of [markPaidOutside, skipOwnerPayment, letAgentTryAgain]) await expect(action(t.db, owner, item.id)).rejects.toThrow(/isn't waiting for you/);
  });

  it("only in the Sui edition", async () => {
    const item = await parkedCy();
    await t.db.agentAccount.update({ where: { id: "main" }, data: { backend: "agent-api" } });
    await expect(markPaidOutside(t.db, owner, item.id)).rejects.toThrow(/Bursr on Sui/);
  });
});
