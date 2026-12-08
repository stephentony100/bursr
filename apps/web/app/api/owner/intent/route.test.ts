import { afterEach, describe, expect, it, vi } from "vitest";

// /api/owner/intent on Sui: a cash-out approval sends only its order's id; everything else is Bursr's record.

const m = vi.hoisted(() => ({ prepare: vi.fn(async () => ({ correlationId: "c" })) }));
vi.mock("@/lib/session", () => ({ getOwner: async () => ({ accountId: "sui:0xabc", demo: false }), appDb: async () => ({ db: true }) }));
vi.mock("@/lib/sui-network", () => ({ isSuiEdition: () => true }));
vi.mock("@/lib/stellar-owner", () => ({ isStellarEdition: () => false, prepareStellarOwnerTx: vi.fn(), submitStellarOwnerTx: vi.fn() }));
vi.mock("@/lib/owner-intents", () => ({ prepareOwnerIntent: vi.fn(), submitOwnerIntent: vi.fn() }));
vi.mock("@/lib/sui-owner", () => ({ prepareSuiOwnerTx: m.prepare, submitSuiOwnerTx: vi.fn(), cancelSuiOwnerTx: vi.fn() }));

import { POST } from "./route";

const req = (body: unknown) => new Request("http://localhost/api/owner/intent", { method: "POST", body: JSON.stringify(body) });
afterEach(() => vi.clearAllMocks());

describe("/api/owner/intent cash_out (Sui)", () => {
  it("passes only the order's id, never an amount or an item", async () => {
    const res = await POST(req({ chain: "sui", step: "prepare", kind: "cash_out", orderId: "cmorder1", amount: "1", itemId: "x" }));
    expect(res.status).toBe(200);
    expect(m.prepare).toHaveBeenCalledWith({ db: true }, expect.anything(), "cash_out", { orderId: "cmorder1" });
  });

  it("refuses an order id that isn't one", async () => {
    expect((await POST(req({ chain: "sui", step: "prepare", kind: "cash_out", orderId: "../x" }))).status).toBe(400);
    expect(m.prepare).not.toHaveBeenCalled();
  });
});
