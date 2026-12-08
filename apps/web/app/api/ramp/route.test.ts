import { afterEach, describe, expect, it, vi } from "vitest";

// /api/ramp: the Sui edition's cash-out steps go to lib/sui-owner.ts and lib/sui-cash-out.ts; the Stellar edition's
// steps are as before. Everything behind the route is a stand-in.

const m = vi.hoisted(() => ({
  sui: false,
  stellar: false,
  owner: { accountId: "sui:0xabc", demo: false } as { accountId: string; demo: boolean } | null,
  startSuiNairaOut: vi.fn(async () => ({ id: "o1", status: "quoted" })),
  suiCashOutStatus: vi.fn(async () => ({ id: "o1", status: "paying" })),
  startSuiNairaIn: vi.fn(async () => ({ id: "n1", status: "awaiting_payment" })),
  suiNairaInStatus: vi.fn(async () => ({ id: "n1", status: "swapping" })),
  verifySuiForNaira: vi.fn(async () => ({ verified: true })),
  startNairaOut: vi.fn(async () => ({ id: "s1", status: "quoted" })),
}));
vi.mock("@/lib/session", () => ({ getOwner: async () => m.owner, appDb: async () => ({ db: true }) }));
vi.mock("@/lib/sui-network", () => ({ isSuiEdition: () => m.sui }));
vi.mock("@/lib/stellar-owner", () => ({ isStellarEdition: () => m.stellar }));
vi.mock("@/lib/sui-owner", () => ({ startSuiNairaOut: m.startSuiNairaOut, startSuiNairaIn: m.startSuiNairaIn, verifySuiForNaira: m.verifySuiForNaira }));
vi.mock("@/lib/sui-cash-out", () => ({ suiCashOutStatus: m.suiCashOutStatus }));
vi.mock("@/lib/sui-naira-in", () => ({ suiNairaInStatus: m.suiNairaInStatus }));
vi.mock("@/lib/ramp-orders", () => ({
  startNairaOut: m.startNairaOut,
  startNairaIn: vi.fn(),
  finishPracticeNairaIn: vi.fn(),
  rampOrderView: vi.fn(),
  startNairaPayouts: vi.fn(),
  verifyForNaira: vi.fn(),
}));

import { POST } from "./route";

const req = (body: unknown) => new Request("http://localhost/api/ramp", { method: "POST", body: JSON.stringify(body) });
afterEach(() => {
  vi.clearAllMocks();
  m.sui = false;
  m.stellar = false;
  m.owner = { accountId: "sui:0xabc", demo: false };
});

describe("/api/ramp on Sui", () => {
  it("starts a cash-out in naira or in dollars, for the signed-in owner", async () => {
    m.sui = true;
    expect((await POST(req({ step: "out_start", ngn: "5000000", bankCode: "058", accountNumber: " 0123456789 " }))).status).toBe(200);
    expect(m.startSuiNairaOut).toHaveBeenLastCalledWith({ db: true }, m.owner, { ngnKobo: 5_000_000n }, "058", "0123456789");
    expect((await POST(req({ step: "out_start", usd: "20000000", bankCode: "058", accountNumber: "0123456789" }))).status).toBe(200);
    expect(m.startSuiNairaOut).toHaveBeenLastCalledWith({ db: true }, m.owner, { usdMicros: 20_000_000n }, "058", "0123456789");
    expect(m.startNairaOut).not.toHaveBeenCalled();
  });

  it("needs exactly one amount, and a signed-in owner", async () => {
    m.sui = true;
    expect((await POST(req({ step: "out_start", bankCode: "058", accountNumber: "0123456789" }))).status).toBe(400);
    expect((await POST(req({ step: "out_start", ngn: "1", usd: "1", bankCode: "058", accountNumber: "0123456789" }))).status).toBe(400);
    m.owner = null;
    expect((await POST(req({ step: "out_start", ngn: "1", bankCode: "058", accountNumber: "0123456789" }))).status).toBe(401);
    expect(m.startSuiNairaOut).not.toHaveBeenCalled();
  });

  it("follows a cash-out; Stellar's other steps aren't part of the Sui edition", async () => {
    m.sui = true;
    const res = await POST(req({ step: "out_status", orderId: "o1" }));
    expect(await res.json()).toEqual({ id: "o1", status: "paying" });
    expect(m.suiCashOutStatus).toHaveBeenCalledWith({ db: true }, "o1");
    expect((await POST(req({ step: "in_paid", orderId: "n1" }))).status).toBe(400);
    expect((await POST(req({ step: "payouts_start" }))).status).toBe(400);
  });

  it("naira in: starts in naira or dollars (exactly one), follows it, and verifies the person, for the signed-in owner", async () => {
    m.sui = true;
    expect((await POST(req({ step: "in_start", ngn: "5000000" }))).status).toBe(200);
    expect(m.startSuiNairaIn).toHaveBeenLastCalledWith({ db: true }, m.owner, { ngnKobo: 5_000_000n });
    expect((await POST(req({ step: "in_start", usd: "20000000" }))).status).toBe(200);
    expect(m.startSuiNairaIn).toHaveBeenLastCalledWith({ db: true }, m.owner, { usdMicros: 20_000_000n });
    expect((await POST(req({ step: "in_start" }))).status).toBe(400);
    expect((await POST(req({ step: "in_start", ngn: "1", usd: "1" }))).status).toBe(400);
    expect(m.startSuiNairaIn).toHaveBeenCalledTimes(2);
    expect(await (await POST(req({ step: "in_status", orderId: "n1" }))).json()).toEqual({ id: "n1", status: "swapping" });
    expect(m.suiNairaInStatus).toHaveBeenCalledWith({ db: true }, "n1");
    const who = { firstName: "Ada", lastName: "Obi", email: "ada@example.com", phone: "08012345678", nin: "12345678901" };
    expect((await POST(req({ step: "verify", ...who }))).status).toBe(200);
    expect(m.verifySuiForNaira).toHaveBeenCalledWith({ db: true }, m.owner, { step: "verify", ...who });
    m.owner = null;
    expect((await POST(req({ step: "in_start", ngn: "5000000" }))).status).toBe(401);
    expect(m.startSuiNairaIn).toHaveBeenCalledTimes(2);
  });

  it("a busy naira service is said plainly", async () => {
    m.sui = true;
    const { LinqError } = await import("@/lib/linq");
    m.startSuiNairaOut.mockRejectedValueOnce(new LinqError("Too many", 429));
    const res = await POST(req({ step: "out_start", ngn: "5000000", bankCode: "058", accountNumber: "0123456789" }));
    expect(res.status).toBe(429);
    expect((await res.json()).error).toMatch(/Nothing was charged/);
  });
});

describe("/api/ramp on Stellar is unchanged", () => {
  it("cash-out in dollars goes to the Stellar order code", async () => {
    m.stellar = true;
    m.owner = { accountId: "stellar:GABC", demo: false };
    expect((await POST(req({ step: "out_start", usd: "20000000", bankCode: "058", accountNumber: "0123456789" }))).status).toBe(200);
    expect(m.startNairaOut).toHaveBeenCalledWith({ db: true }, m.owner, 20_000_000n, "058", "0123456789");
    expect(m.startSuiNairaOut).not.toHaveBeenCalled();
  });

  it("anywhere else: not here", async () => {
    expect((await POST(req({ step: "out_start", usd: "1", bankCode: "058", accountNumber: "0123456789" }))).status).toBe(404);
  });
});
