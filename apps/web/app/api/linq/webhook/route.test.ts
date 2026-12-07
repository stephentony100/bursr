import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ update: vi.fn(async () => {}), onramp: vi.fn(async () => {}), refunds: vi.fn(async () => {}) }));
vi.mock("@/lib/db", () => ({ db: () => ({}) }));
vi.mock("@/lib/ramp-orders", () => ({ applyLinqUpdate: calls.update, applyLinqOnrampUpdate: calls.onramp, returnRefunds: calls.refunds }));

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
  it.each(["usdsui", "sui", "stellar", null, undefined])("applies a signed event for an order on chain %s", async (chain) => {
    const res = await POST(signed({ ...event, chain }));
    expect(res.status).toBe(200);
    expect(calls.update).toHaveBeenCalledWith(expect.anything(), "ord_sui_1", "disbursed", "order.completed");
    expect(calls.onramp).toHaveBeenCalledWith(expect.anything(), "ord_sui_1", "disbursed", "order.completed");
  });

  it("returns refunds after a failed order", async () => {
    const res = await POST(signed({ ...event, event: "order.failed", status: "failed" }));
    expect(res.status).toBe(200);
    expect(calls.refunds).toHaveBeenCalledTimes(1);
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
