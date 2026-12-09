import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  update: vi.fn(async () => {}),
  onramp: vi.fn(async () => {}),
  refunds: vi.fn(async () => {}),
  sui: vi.fn(async () => {}),
  suiCashOut: vi.fn(async () => {}),
  suiNairaIn: vi.fn(async () => {}),
  isSui: vi.fn(async () => false),
}));
vi.mock("@/lib/db", () => ({ db: () => ({}) }));
vi.mock("@/lib/ramp-orders", () => ({ applyLinqUpdate: calls.update, applyLinqOnrampUpdate: calls.onramp, returnRefunds: calls.refunds }));
vi.mock("@/lib/sui-naira", () => ({ applySuiLinqUpdate: calls.sui, isSuiLinqOrder: calls.isSui }));
vi.mock("@/lib/sui-cash-out", () => ({ applySuiCashOutUpdate: calls.suiCashOut }));
vi.mock("@/lib/sui-naira-in", () => ({ applySuiNairaInUpdate: calls.suiNairaIn }));

import { POST } from "./route";

const SECRET = "whsec_test";
function signed(body: unknown, secret = SECRET) {
  const raw = JSON.stringify(body);
  return new Request("http://localhost/api/linq/webhook", { method: "POST", body: raw, headers: { "x-linq-signature": "sha256=" + createHmac("sha256", secret).update(raw).digest("hex") } });
}
// Linq's documented payload; its example names a Sui order's chain "usdsui".
const event = { event: "order.completed", orderId: "ord_sui_1", amountStableCoin: 3.03, amountNGN: 5000, amountFormatted: "₦5,000.00", currency: "NGN", chain: "usdsui", txHash: "0xabc", status: "disbursed", timestamp: "2026-12-07T10:00:00Z" };

beforeEach(() => vi.stubEnv("LINQ_WEBHOOK_SECRET", SECRET));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("Linq webhook", () => {
  it.each(["stellar", null, undefined])("a Stellar order (chain %s) goes to the Stellar handlers as before", async (chain) => {
    const res = await POST(signed({ ...event, chain }));
    expect(res.status).toBe(200);
    expect(calls.update).toHaveBeenCalledWith(expect.anything(), "ord_sui_1", "disbursed", "order.completed");
    expect(calls.onramp).toHaveBeenCalledWith(expect.anything(), "ord_sui_1", "disbursed", "order.completed");
    expect(calls.sui).not.toHaveBeenCalled();
    expect(calls.suiCashOut).not.toHaveBeenCalled();
    expect(calls.suiNairaIn).not.toHaveBeenCalled();
  });

  it("returns refunds after a failed Stellar order", async () => {
    const res = await POST(signed({ ...event, chain: "stellar", event: "order.failed", status: "failed" }));
    expect(res.status).toBe(200);
    expect(calls.refunds).toHaveBeenCalledTimes(1);
  });

  it.each(["usdsui", "sui"])("a Sui order (chain %s) goes only to the Sui handler: never the Stellar ones, never their refunds", async (chain) => {
    for (const e of [event, { ...event, event: "order.failed", status: "failed" }]) {
      const res = await POST(signed({ ...e, chain }));
      expect(res.status).toBe(200);
    }
    expect(calls.sui).toHaveBeenCalledWith(expect.anything(), "ord_sui_1", "disbursed", "order.completed");
    expect(calls.sui).toHaveBeenCalledWith(expect.anything(), "ord_sui_1", "failed", "order.failed");
    expect(calls.suiCashOut).toHaveBeenCalledWith(expect.anything(), "ord_sui_1", "failed", "order.failed");
    expect(calls.update).not.toHaveBeenCalled();
    expect(calls.onramp).not.toHaveBeenCalled();
    expect(calls.refunds).not.toHaveBeenCalled();
  });

  it("a Sui naira payout is found by its order even when the event names no chain (or another): Sui handler only", async () => {
    calls.isSui.mockResolvedValue(true);
    const res = await POST(signed({ ...event, chain: null, event: "order.failed", status: "failed" }));
    expect(res.status).toBe(200);
    expect(calls.isSui).toHaveBeenCalledWith(expect.anything(), "ord_sui_1");
    expect(calls.sui).toHaveBeenCalledTimes(1);
    expect(calls.refunds).not.toHaveBeenCalled();
    expect(calls.update).not.toHaveBeenCalled();
    calls.isSui.mockResolvedValue(false);
  });

  it("a Sui naira-in (delivered on Stellar, so its event may say stellar) is found by its order: the Sui naira-in handler only, recording Linq's payment", async () => {
    calls.isSui.mockResolvedValue(true);
    const res = await POST(signed({ ...event, orderId: "on_1", chain: "stellar", status: "completed", txHash: "a1".repeat(32), amountStableCoin: 31.25 }));
    expect(res.status).toBe(200);
    // Recorded only, with Linq's payment: the money moves on at the next status check or agent run, not in Linq's request.
    expect(calls.suiNairaIn).toHaveBeenCalledWith(expect.anything(), "on_1", "completed", "order.completed", { txHash: "a1".repeat(32), amount: 31.25, advance: false });
    expect(calls.onramp).not.toHaveBeenCalled();
    expect(calls.update).not.toHaveBeenCalled();
    expect(calls.refunds).not.toHaveBeenCalled();
    calls.isSui.mockResolvedValue(false);
  });

  it("refuses an unsigned or wrongly signed event", async () => {
    expect((await POST(signed(event, "other"))).status).toBe(401);
    expect((await POST(new Request("http://localhost/api/linq/webhook", { method: "POST", body: JSON.stringify(event) }))).status).toBe(401);
    expect(calls.update).not.toHaveBeenCalled();
  });

  it("refuses an event without an order id", async () => {
    expect((await POST(signed({ ...event, orderId: "" }))).status).toBe(400);
    expect(calls.update).not.toHaveBeenCalled();
  });
});
