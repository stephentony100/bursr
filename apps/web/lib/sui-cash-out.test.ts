import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyLinqOnrampUpdate, applyLinqUpdate, refreshLinqOrders } from "./ramp-orders";
import { refreshSuiCashOuts, settleSuiCashOuts, suiCashOutStatus } from "./sui-cash-out";
import { applySuiLinqUpdate, isSuiLinqOrder, SUI_CASH_OUT } from "./sui-naira";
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
    await applySuiLinqUpdate(t.db, "ord_sui_1", "disbursed", "order.completed");
    await applySuiLinqUpdate(t.db, "ord_sui_1", "disbursed", "order.completed");
    expect(await order(o.id)).toMatchObject({ status: "done" });
    expect((await audits()).map((a) => a.message)).toEqual(["₦50,000 reached your GTBank account (ADA OBI)."]);
  });

  it("the bank payout failed: refunded (the USDC comes back to the vault, where the sweep pulls it in)", async () => {
    const o = await cashOut();
    await applySuiLinqUpdate(t.db, "ord_sui_1", "failed", "order.failed");
    expect(await order(o.id)).toMatchObject({ status: "refunded" });
    expect((await audits()).map((a) => a.message)).toEqual(["Cashing out ₦50,000 didn't reach your bank: the bank payout failed. The $31.26 is coming back to your Bursr wallet."]);
  });

  it("Linq never saw the money in time: failed", async () => {
    const o = await cashOut();
    await applySuiLinqUpdate(t.db, "ord_sui_1", "timeout: no deposit received");
    expect(await order(o.id)).toMatchObject({ status: "failed" });
  });

  it("still on its way: nothing changes; an order not yet sent, or finished, is never moved", async () => {
    const o = await cashOut();
    await applySuiLinqUpdate(t.db, "ord_sui_1", "processing: in bank queue", "order.processing");
    expect(await order(o.id)).toMatchObject({ status: "paying" });
    const quoted = await cashOut({ providerOrderId: "ord_q", status: "quoted", txHash: null });
    await applySuiLinqUpdate(t.db, "ord_q", "disbursed");
    expect(await order(quoted.id)).toMatchObject({ status: "quoted" });
    const done = await cashOut({ providerOrderId: "ord_d", status: "done" });
    await applySuiLinqUpdate(t.db, "ord_d", "failed", "order.failed");
    expect(await order(done.id)).toMatchObject({ status: "done" });
    expect(await audits()).toHaveLength(0);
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
    await applySuiLinqUpdate(t.db, "ord_st", "disbursed", "order.completed");
    expect(await order(stellar.id)).toMatchObject({ status: "paying" });
    await applyLinqUpdate(t.db, "ord_st", "disbursed", "order.completed");
    expect(await order(stellar.id)).toMatchObject({ status: "done" });
  });
});

describe("the status check (Linq tries each webhook once)", () => {
  it("asks Linq about each confirmed cash-out on its way and applies the same mapping; one failing check never stops the rest", async () => {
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
    expect((await order(c.id)).status).toBe("refunded");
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
