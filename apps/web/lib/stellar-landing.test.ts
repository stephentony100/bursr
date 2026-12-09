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
    latestClosedAt: async () => (calls.push("latest"), MAX_TIME + 600),
    accountSeq: async () => (calls.push("seq"), 499n),
    rpcByHash: async () => (calls.push("rpc"), "notFound"),
    ...over,
  };
}

describe("stellarTxLanding: never a resend on a Horizon that lags", () => {
  it("Horizon has it: done or failed", async () => {
    expect(await stellarTxLanding(payment, lookups({ byHash: async () => "done" }))).toBe("done");
    expect(await stellarTxLanding(payment, lookups({ byHash: async () => "failed" }))).toBe("failed");
  });

  it("not found, but Horizon's latest ledger closed before the payment's last valid time (plus a grace): pending", async () => {
    const io = lookups({ latestClosedAt: async () => MAX_TIME + 60 });
    expect(await stellarTxLanding(payment, io)).toBe("pending");
    expect(io.calls).not.toContain("seq");
  });

  it("not found, Horizon caught up, and the account's sequence never reached the payment's: never", async () => {
    expect(await stellarTxLanding(payment, lookups())).toBe("never");
  });

  it("not found, but the sequence moved past it: landed or replaced, so it is looked up by hash on Stellar RPC", async () => {
    expect(await stellarTxLanding(payment, lookups({ accountSeq: async () => 500n, rpcByHash: async () => "done" }))).toBe("done");
    expect(await stellarTxLanding(payment, lookups({ accountSeq: async () => 501n, rpcByHash: async () => "notFound" }))).toBe("never");
    expect(
      await stellarTxLanding(
        payment,
        lookups({
          accountSeq: async () => 501n,
          rpcByHash: async () => {
            throw new Error("rpc down");
          },
        }),
      ),
    ).toBe("pending");
  });

  it("Horizon can't say: it throws, and nothing is decided", async () => {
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
