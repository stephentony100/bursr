import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { loadSampleBusiness } from "./demo-loader";
import { NAIRA_BANK } from "./naira-payee";
import { demoOwner } from "./owner";
import { requestOneOffPayment } from "./owner-actions";
import { paymentStatus } from "./payment-status";
import { createTestDb } from "./test-db";

// The chat card's live line: it says "Sending…" only when something is on its way.

process.env.BURSAR_AGENT = "off";
const t = createTestDb();
afterAll(() => t.close());
const owner = demoOwner();

beforeEach(async () => {
  await t.reset();
  await loadSampleBusiness(t.db);
}, 120_000);

async function oneOff() {
  const p = await t.db.payee.findFirstOrThrow({ where: { name: "Bisi Adeyemi (head chef)" } });
  const { itemId } = await requestOneOffPayment(t.db, owner, { payeeId: p.id, amountUsd: 5_000_000n, note: "Bonus" });
  return { p, itemId };
}

describe("a chat payment's status line", () => {
  it("not picked up yet, nothing in its way: Sending…", async () => {
    const { itemId } = await oneOff();
    expect(await paymentStatus(t.db, itemId)).toMatchObject({ status: "sending", text: "Sending…" });
  });

  it("held by the agent: On hold, with the reason", async () => {
    const { itemId } = await oneOff();
    await t.db.planItem.update({ where: { id: itemId }, data: { placement: "held", reason: "Already being paid for this payday" } });
    expect(await paymentStatus(t.db, itemId)).toMatchObject({ status: "waiting", text: "On hold: Already being paid for this payday" });
  });

  it("someone paid in naira: waits for the owner to pay them in naira", async () => {
    const { itemId } = await oneOff();
    await t.db.planItem.update({ where: { id: itemId }, data: { payout: JSON.stringify({ token: NAIRA_BANK, address: "058:0123456789", memo: "BISI ADEYEMI" }) } });
    expect(await paymentStatus(t.db, itemId)).toMatchObject({ status: "waiting", text: "Waiting for you to pay them in naira" });
    await t.db.planItem.update({ where: { id: itemId }, data: { payStatus: "waiting", payCode: "transient", payReason: "Paid in naira" } });
    expect(await paymentStatus(t.db, itemId)).toMatchObject({ status: "waiting", text: "Waiting for you to pay them in naira" });
  });

  it("live, someone the owner's wallet hasn't confirmed: waits for the wallet", async () => {
    const { p, itemId } = await oneOff();
    await t.db.payee.update({ where: { id: p.id }, data: { trustedAt: null } });
    await t.db.agentAccount.updateMany({ data: { backend: "agent-api" } });
    expect(await paymentStatus(t.db, itemId)).toMatchObject({ status: "waiting", text: `Waiting for your wallet to confirm ${p.name}` });
  });

  it("paid, failed, waiting for money", async () => {
    const { itemId } = await oneOff();
    await t.db.planItem.update({ where: { id: itemId }, data: { payStatus: "waiting", payCode: "funds", payReason: "Waiting for money in your Bursr wallet" } });
    expect(await paymentStatus(t.db, itemId)).toMatchObject({ status: "waiting", text: "Waiting for money in your Bursr wallet" });
    await t.db.planItem.update({ where: { id: itemId }, data: { payStatus: "failed", payReason: "Refused." } });
    expect(await paymentStatus(t.db, itemId)).toMatchObject({ status: "failed", text: "Didn't go through. Refused." });
    await t.db.planItem.update({ where: { id: itemId }, data: { payStatus: "delivered" } });
    expect(await paymentStatus(t.db, itemId)).toMatchObject({ status: "paid", text: "Paid ✓ Bisi Adeyemi (head chef) received it." });
    expect(await paymentStatus(t.db, "nope")).toMatchObject({ status: "failed" });
  });
});
