import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyLinqOnrampUpdate, applyLinqUpdate, refreshLinqOrders } from "./ramp-orders";
import { applySuiCashOutUpdate, refreshSuiCashOuts, settleSuiCashOuts, suiCashOutStatus, suiCashOutView } from "./sui-cash-out";
import { matchLinqRefunds } from "./sui-linq-unclear";
import { suiCashOutWords } from "../components/sui-outcome";
import { adminCsv, adminStats } from "./admin";
import { earnedOn } from "./earnings";
import { applySuiLinqUpdate, creditSuiFee, isSuiLinqOrder, LINQ_UNCLEAR_WORDS, SUI_CASH_OUT, suiFeeCredit } from "./sui-naira";
import { createTestDb } from "./test-db";

// The owner's cash-out from the Sui wallet after it was sent: Linq's word on it (webhook and status check), the refund
// that lands on the vault, and the Stellar edition's order code never touching it. No network: Linq's status and the
// network's answer are stand-ins.

const t = createTestDb();
const NOW = new Date("2026-12-09T10:00:00Z");

beforeEach(async () => {
  await t.db.rampOrder.deleteMany();
  await t.reset();
  await t.db.business.create({ data: { name: "Mama Put", ownerAccountId: "sui:0xabc", rules: "{}" } });
});
afterAll(() => t.close());

async function cashOut(over: Record<string, unknown> = {}) {
  return t.db.rampOrder.create({
    data: {
      kind: SUI_CASH_OUT,
      provider: "linq",
      status: "paying",
      usdMicros: "31260000",
      ngnKobo: "5000000",
      koboPerUsd: "159950",
      bankCode: "058",
      bankName: "GTBank",
      accountNumber: "0123456789",
      accountName: "ADA OBI",
      depositAddress: "0x" + "de".repeat(32),
      providerOrderId: "ord_sui_1",
      bursrFeeMicros: "150000",
      setupFeeMicros: "500000",
      deliverTo: "0x" + "77".repeat(32),
      txHash: "DIGEST1",
      expiresAt: new Date(NOW.getTime() + 9 * 60_000),
      createdAt: NOW,
      ...over,
    },
  });
}
const order = (id: string) => t.db.rampOrder.findUniqueOrThrow({ where: { id } });
const audits = () => t.db.auditEvent.findMany({ where: { kind: "sui_cash_out_update" }, orderBy: { at: "asc" } });

describe("Linq's word on a Sui cash-out (webhook)", () => {
  it("is found as a Sui order, so the webhook sends it to the Sui handler only", async () => {
    await cashOut();
    expect(await isSuiLinqOrder(t.db, "ord_sui_1")).toBe(true);
    expect(await isSuiLinqOrder(t.db, "ord_other")).toBe(false);
  });

  it("disbursed: done, once, with plain words", async () => {
    const o = await cashOut();
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "disbursed", "order.completed");
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "disbursed", "order.completed");
    expect(await order(o.id)).toMatchObject({ status: "done" });
    expect((await audits()).map((a) => a.message)).toEqual(["₦50,000 reached your GTBank account (ADA OBI)."]);
  });

  it("the bank payout failed after the wallet paid: held (not refunded until the money is seen back), said once", async () => {
    const o = await cashOut();
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "failed", "order.failed", { now: NOW });
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "failed", "order.failed", { now: NOW });
    expect(await order(o.id)).toMatchObject({ status: "held" });
    expect((await audits()).map((a) => a.message)).toEqual([`Cashing out ₦50,000: ${LINQ_UNCLEAR_WORDS}`]);
    expect(suiCashOutWords(suiCashOutView(await order(o.id)))).toEqual({ tone: "waiting", text: LINQ_UNCLEAR_WORDS });
    expect(await suiFeeCredit(t.db, "main")).toBe(0n);
  });

  it("Linq never saw the money in time, though the wallet paid: held too", async () => {
    const o = await cashOut();
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "timeout: no deposit received", undefined, { now: NOW });
    expect(await order(o.id)).toMatchObject({ status: "held" });
  });

  it("held: a later 'disbursed' makes it done; a refund of exactly what was sent makes it refunded, with the fee credited", async () => {
    const a = await cashOut();
    const b = await cashOut({ providerOrderId: "ord_sui_2" });
    await t.db.setting.create({ data: { key: "sui_naira_setup_fee", value: `ramp:${b.id}` } });
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "failed", "order.failed", { now: NOW });
    await applySuiCashOutUpdate(t.db, "ord_sui_2", "failed", "order.failed", { now: NOW });
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "disbursed", "order.completed", { now: NOW });
    expect(await order(a.id)).toMatchObject({ status: "done" });
    // The sweep pulls in 31.26 USDC (and something else): the held cash-out of exactly that amount is refunded, once.
    expect(await matchLinqRefunds(t.db, [5_000_000n, 31_260_000n])).toBe(1);
    expect(await order(b.id)).toMatchObject({ status: "refunded" });
    expect(await suiFeeCredit(t.db, "main")).toBe(150_000n);
    expect(await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } })).toBeNull();
    expect(await matchLinqRefunds(t.db, [31_260_000n])).toBe(0);
    expect(await suiFeeCredit(t.db, "main")).toBe(150_000n);
    expect((await adminStats(t.db)).linqHeld).toEqual([]);
  });

  it("held cash-outs (and naira payouts) are listed on /admin", async () => {
    const o = await cashOut();
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "failed", "order.failed", { now: NOW });
    expect((await adminStats(t.db)).linqHeld).toMatchObject([{ kind: "cash_out", id: o.id, business: "Mama Put", ngnKobo: 5_000_000n, usdMicros: 31_260_000n }]);
  });

  it("still on its way: nothing changes; an order not yet sent, or finished, is never moved", async () => {
    const o = await cashOut();
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "processing: in bank queue", "order.processing");
    expect(await order(o.id)).toMatchObject({ status: "paying" });
    const quoted = await cashOut({ providerOrderId: "ord_q", status: "quoted", txHash: null });
    await applySuiCashOutUpdate(t.db, "ord_q", "disbursed");
    expect(await order(quoted.id)).toMatchObject({ status: "quoted" });
    const done = await cashOut({ providerOrderId: "ord_d", status: "done" });
    await applySuiCashOutUpdate(t.db, "ord_d", "failed", "order.failed");
    expect(await order(done.id)).toMatchObject({ status: "done" });
    expect(await audits()).toHaveLength(0);
  });
});

describe("Linq's word on a cash-out whose send the network hadn't confirmed: the send is settled first", () => {
  const unconfirmed = () => cashOut({ txHash: "DIGEST2@11", createdAt: new Date(), expiresAt: new Date(Date.now() + 9 * 60_000) });

  it("it went through: recorded as sent (once), then Linq's word applies", async () => {
    const o = await unconfirmed();
    const status = vi.fn(async () => ({ state: "done" as const }));
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "disbursed", "order.completed", { status });
    expect(status).toHaveBeenCalledWith("DIGEST2", { maxEpoch: "11" });
    expect(await order(o.id)).toMatchObject({ status: "done", txHash: "DIGEST2" });
    expect(await t.db.auditEvent.count({ where: { kind: "owner_cash_out" } })).toBe(1);
  });

  it("it never happened: back to the owner, its setup fee claim freed and said so; Linq's word isn't applied", async () => {
    const o = await unconfirmed();
    await t.db.setting.create({ data: { key: "sui_naira_setup_fee", value: `ramp:${o.id}` } });
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "failed", "order.failed", { status: async () => ({ state: "failed", neverHappened: true }) });
    expect(await order(o.id)).toMatchObject({ status: "quoted", txHash: null });
    expect(await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } })).toBeNull();
    expect(await t.db.auditEvent.count({ where: { kind: "owner_cash_out_failed" } })).toBe(1);
    expect(await audits()).toHaveLength(0);
    expect(await suiFeeCredit(t.db, "main")).toBe(0n);
  });

  it("the network can't say yet: nothing moves", async () => {
    const o = await unconfirmed();
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "disbursed", "order.completed", { status: async () => ({ state: "pending" }) });
    expect(await order(o.id)).toMatchObject({ status: "paying", txHash: "DIGEST2@11" });
    expect(await audits()).toHaveLength(0);
  });

  it("a refund credits Bursr's percentage fee and releases its setup fee claim, once however often Linq says it failed", async () => {
    const o = await cashOut();
    await t.db.setting.create({ data: { key: "sui_naira_setup_fee", value: `ramp:${o.id}` } });
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "failed", "order.failed");
    // Linq's word alone keeps the claim: nothing came back yet.
    expect((await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } }))?.value).toBe(`ramp:${o.id}`);
    await matchLinqRefunds(t.db, [31_260_000n]);
    expect(await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } })).toBeNull();
    await t.db.setting.create({ data: { key: "sui_naira_setup_fee", value: "next-payment" } });
    await applySuiCashOutUpdate(t.db, "ord_sui_1", "failed", "order.failed");
    expect(await suiFeeCredit(t.db, "main")).toBe(150_000n);
    expect((await t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } }))?.value).toBe("next-payment");
  });
});

describe("Bursr's own records of Sui cash-outs", () => {
  it("the admin view counts the fee on a refunded cash-out (kept, now as credit), less any credit used, and shows credits owed", async () => {
    await cashOut({ status: "refunded" });
    await cashOut({ providerOrderId: "ord_2", status: "done", creditUsedMicros: "150000", txHash: "DIGEST9" });
    await cashOut({ providerOrderId: "ord_3", status: "expired", txHash: null });
    await creditSuiFee(t.db, "main", "ramp:x", 650_000n);
    const s = await adminStats(t.db);
    expect(s.weeks.reduce((sum, w) => sum + w.feesMicros, 0n)).toBe(650_000n + 500_000n);
    expect(s.feeCreditsOwedMicros).toBe(650_000n);
  });

  it("receipts are plain: the bare digest, or 'already paid', never the raw reference", async () => {
    await cashOut({ txHash: "DIGEST3@11", status: "paying" });
    await cashOut({ providerOrderId: "ord_2", txHash: "already-paid", status: "done" });
    const s = await adminStats(t.db);
    expect(s.recent.map((r) => r.txHash).sort()).toEqual(["DIGEST3", "already paid"]);
    const csv = await adminCsv(t.db, "naira");
    const lines = csv.trim().split("\n");
    expect(lines.filter((l) => l.endsWith(",DIGEST3"))).toHaveLength(1);
    expect(lines.filter((l) => l.endsWith(",already paid"))).toHaveLength(1);
    expect(csv).not.toContain("@11");
  });

  it("the Stellar fee account's earnings never count a Sui cash-out", () => {
    const o = { kind: SUI_CASH_OUT, status: "done", provider: "linq", usdMicros: "1000000", bursrFeeMicros: "100000", setupFeeMicros: "0", deliverTo: null };
    expect(earnedOn(o)).toBe(0n);
    expect(earnedOn({ ...o, kind: "off" })).toBe(100_000n);
  });
});

describe("the Stellar edition's order code never touches a Sui cash-out", () => {
  it("Stellar's update handlers leave it as it is", async () => {
    const o = await cashOut();
    await applyLinqUpdate(t.db, "ord_sui_1", "failed", "order.failed");
    await applyLinqOnrampUpdate(t.db, "ord_sui_1", "completed", "order.completed");
    expect(await order(o.id)).toMatchObject({ status: "paying", txHash: "DIGEST1" });
    expect(await t.db.auditEvent.count()).toBe(0);
  });

  it("Stellar's status check doesn't ask Linq about it, nor return it as a refund", async () => {
    const o = await cashOut();
    vi.stubEnv("LINQ_BASE_URL", "");
    await refreshLinqOrders(t.db); // would need Linq (and the Stellar fee account) if it took this order
    vi.unstubAllEnvs();
    expect(await order(o.id)).toMatchObject({ status: "paying" });
  });

  it("a Stellar cash-out is still Stellar's: the Sui handler leaves it alone", async () => {
    const stellar = await cashOut({ kind: "off", providerOrderId: "ord_st", txHash: "abc" });
    expect(await isSuiLinqOrder(t.db, "ord_st")).toBe(false);
    await applySuiCashOutUpdate(t.db, "ord_st", "disbursed", "order.completed");
    await applySuiLinqUpdate(t.db, "ord_st", "disbursed", "order.completed");
    expect(await order(stellar.id)).toMatchObject({ status: "paying" });
    await applyLinqUpdate(t.db, "ord_st", "disbursed", "order.completed");
    expect(await order(stellar.id)).toMatchObject({ status: "done" });
  });
});

describe("the status check (Linq tries each webhook once)", () => {
  it("asks Linq about each cash-out on its way and applies the same mapping; one failing check never stops the rest", async () => {
    const a = await cashOut();
    const b = await cashOut({ providerOrderId: "ord_sui_2" });
    const c = await cashOut({ providerOrderId: "ord_sui_3" });
    const linqStatus = vi.fn(async (id: string) => {
      if (id === "ord_sui_1") throw new Error("Linq is down");
      return { status: id === "ord_sui_2" ? "Settled in treasury" : "failed" };
    });
    await refreshSuiCashOuts(t.db, { now: NOW, linqStatus });
    expect(linqStatus).toHaveBeenCalledTimes(3);
    expect((await order(a.id)).status).toBe("paying");
    expect((await order(b.id)).status).toBe("done");
    expect((await order(c.id)).status).toBe("held");
    // Held: asked again only after an hour.
    linqStatus.mockClear();
    await refreshSuiCashOuts(t.db, { now: new Date(NOW.getTime() + 30 * 60_000), linqStatus });
    expect(linqStatus.mock.calls.map(([id]) => id)).toEqual(["ord_sui_1"]);
    linqStatus.mockClear();
    await refreshSuiCashOuts(t.db, { now: new Date(NOW.getTime() + 61 * 60_000), linqStatus });
    expect(linqStatus.mock.calls.map(([id]) => id).sort()).toEqual(["ord_sui_1", "ord_sui_3"]);
  });

  it("a send the network hadn't confirmed is asked first; a quoted order too old to send expires", async () => {
    const sent = await cashOut({ txHash: "DIGEST2@11" });
    const old = await cashOut({ providerOrderId: "ord_old", status: "quoted", txHash: null, createdAt: new Date(NOW.getTime() - 10 * 60_000) });
    const status = vi.fn(async () => ({ state: "done" as const }));
    await settleSuiCashOuts(t.db, { now: NOW, status });
    expect(status).toHaveBeenCalledWith("DIGEST2", { maxEpoch: "11" });
    expect(await order(sent.id)).toMatchObject({ status: "paying", txHash: "DIGEST2" });
    expect(await order(old.id)).toMatchObject({ status: "expired" });
    expect(await t.db.auditEvent.count({ where: { kind: "owner_cash_out" } })).toBe(1);
  });

  it("the screens' status: settled and checked first; another business's or a Stellar order is not found", async () => {
    const o = await cashOut();
    const view = await suiCashOutStatus(t.db, o.id, { now: NOW, linqStatus: async () => ({ status: "disbursed" }) });
    expect(view).toMatchObject({ id: o.id, status: "done", ngn: "₦50,000", total: "$31.91", feeTotal: "$0.65", txHash: "DIGEST1" });
    const stellar = await cashOut({ kind: "off", providerOrderId: "ord_st" });
    expect(await suiCashOutStatus(t.db, stellar.id, { now: NOW, linqStatus: async () => ({ status: "initiated" }) })).toBeNull();
  });
});
