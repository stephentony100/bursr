import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stellarTxLanding, usdcPaidIn, type LandingLookups } from "./stellar";
import { STELLAR_USDC_ISSUER } from "./stellar-vault";

// lib/stellar.ts: telling a payment that never landed from one a lagging Horizon hasn't shown yet, and proving what a
// transaction paid into Bursr's fee account. No network: Horizon and Stellar RPC are stand-ins.

const HASH = "ab".repeat(32);
const FEE = "GFEEACCOUNT";
const MAX_TIME = 1_800_000_000;
const payment = { hash: HASH, seq: "500", maxTime: MAX_TIME, source: FEE };

function lookups(over: Partial<LandingLookups> = {}): LandingLookups & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    byHash: async () => (calls.push("byHash"), "notFound"),
    // RPC is past the payment's last valid time, and still keeps every ledger it could have landed in.
    rpcByHash: async () => (calls.push("rpc"), { state: "notFound", latestCloseTime: MAX_TIME + 600, oldestCloseTime: MAX_TIME - 86_400 }),
    accountSeq: async () => (calls.push("seq"), 501n),
    ...over,
  };
}
const rpcSays = (latestCloseTime: number, oldestCloseTime: number, state: "done" | "failed" | "notFound" = "notFound") => async () => ({ state, latestCloseTime, oldestCloseTime });

describe("stellarTxLanding: never a resend on a Horizon that lags, never past what RPC can see", () => {
  it("Horizon or RPC has it: done or failed", async () => {
    expect(await stellarTxLanding(payment, lookups({ byHash: async () => "done" }))).toBe("done");
    expect(await stellarTxLanding(payment, lookups({ byHash: async () => "failed" }))).toBe("failed");
    // A load-balanced Horizon answering from a node behind: RPC has it.
    expect(await stellarTxLanding(payment, lookups({ rpcByHash: rpcSays(MAX_TIME + 600, MAX_TIME - 86_400, "done") }))).toBe("done");
  });

  it("RPC's latest ledger closed before the payment's last valid time (plus a grace): pending", async () => {
    const io = lookups({ rpcByHash: rpcSays(MAX_TIME + 60, MAX_TIME - 86_400), accountSeq: async () => 1n });
    expect(await stellarTxLanding(payment, io)).toBe("pending");
    expect(io.calls).not.toContain("seq");
  });

  it("RPC past it, and the account's sequence (read from RPC) never reached the payment's: never", async () => {
    expect(await stellarTxLanding(payment, lookups({ accountSeq: async () => 499n, rpcByHash: rpcSays(MAX_TIME + 600, MAX_TIME + 500) }))).toBe("never");
  });

  it("the sequence moved past it: never only while RPC still keeps every ledger it could have landed in", async () => {
    expect(await stellarTxLanding(payment, lookups())).toBe("never");
    // RPC's oldest ledger is newer than when the payment could first land (retention): it can't tell, so pending.
    expect(await stellarTxLanding(payment, lookups({ rpcByHash: rpcSays(MAX_TIME + 600, MAX_TIME - 200) }))).toBe("pending");
  });

  it("RPC can't answer: pending; Horizon can't answer: it throws, and nothing is decided", async () => {
    expect(await stellarTxLanding(payment, lookups({ rpcByHash: async () => Promise.reject(new Error("rpc down")) }))).toBe("pending");
    expect(await stellarTxLanding(payment, lookups({ accountSeq: async () => Promise.reject(new Error("rpc down")) }))).toBe("pending");
    await expect(stellarTxLanding(payment, lookups({ byHash: async () => Promise.reject(new Error("503")) }))).rejects.toThrow("503");
  });
});

describe("usdcPaidIn: what one transaction paid into the fee account", () => {
  const fetchMock = vi.fn<typeof fetch>();
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("sums USDC payments, path payments and contract transfers to the account; nothing else counts", async () => {
    fetchMock.mockResolvedValueOnce(reply({ successful: true })).mockResolvedValueOnce(
      reply({
        _embedded: {
          records: [
            { type: "payment", to: FEE, asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: STELLAR_USDC_ISSUER, amount: "31.2500000" },
            { type: "path_payment_strict_receive", to: FEE, asset_code: "USDC", asset_issuer: STELLAR_USDC_ISSUER, amount: "0.0000001" },
            { type: "payment", to: "GSOMEONEELSE", asset_code: "USDC", asset_issuer: STELLAR_USDC_ISSUER, amount: "99" },
            { type: "payment", to: FEE, asset_code: "USDC", asset_issuer: "GFAKEISSUER", amount: "99" },
            { type: "payment", to: FEE, asset_type: "native", amount: "99" },
            { type: "invoke_host_function", asset_balance_changes: [{ type: "transfer", to: FEE, asset_code: "USDC", asset_issuer: STELLAR_USDC_ISSUER, amount: "1" }] },
          ],
        },
      }),
    );
    expect(await usdcPaidIn(HASH, FEE)).toBe(322_500_001n);
    expect(String(fetchMock.mock.calls[1][0])).toContain(`/transactions/${HASH}/payments`);
  });

  it("not on Horizon (yet): null; a failed transaction: 0", async () => {
    fetchMock.mockResolvedValueOnce(reply({ status: 404 }, 404));
    expect(await usdcPaidIn(HASH, FEE)).toBeNull();
    fetchMock.mockResolvedValueOnce(reply({ successful: false }));
    expect(await usdcPaidIn(HASH, FEE)).toBe(0n);
  });
});
