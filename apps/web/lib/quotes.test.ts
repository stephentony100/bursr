import { isValidSuiAddress } from "@mysten/sui/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUI_USDC_ONECLICK } from "./oneclick";
import { quotePayout } from "./quotes";
import { suiUsdcToken } from "./sui-network";
import { USDC_NEAR, USDT_TRON } from "./test-fixtures";

// lib/quotes.ts: what a payment costs, from a DRY 1Click quote (never a deposit
// address). fetch is faked: no network here.

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const M = 1_000_000n;
const TRON = { token: USDT_TRON, address: "TXYZ1234567890abcdefghijklmnopqrst", memo: null };
const dryReply = () =>
  new Response(JSON.stringify({ quote: { amountIn: "50650000", minAmountIn: "50150000", amountOut: "50000000", withdrawFee: "1000000", timeEstimate: 40 } }), { status: 200 });

describe("quotePayout in the Sui edition (the treasury is USDC on Sui)", () => {
  it("USDC on Sui to a Sui address needs no quote: the vault pays it as it is, with no fee", async () => {
    const usdc = suiUsdcToken();
    const r = await quotePayout(usdc, { token: usdc, address: `0x${"a1".repeat(32)}`, memo: null }, 20n * M);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r).toMatchObject({ ok: true, quote: { amountIn: "20000000", minAmountIn: "20000000", amountOut: "20000000", withdrawFee: "0" } });
  });

  it("another chain: a dry quote from 1Click's Sui USDC, deposited and refunded on Sui, delivered on their chain", async () => {
    fetchMock.mockResolvedValue(dryReply());
    const vault = `0x${"77".repeat(32)}`;
    const r = await quotePayout(suiUsdcToken(), TRON, 50n * M, vault);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body).toMatchObject({
      dry: true,
      swapType: "EXACT_OUTPUT",
      originAsset: SUI_USDC_ONECLICK,
      depositType: "ORIGIN_CHAIN",
      refundType: "ORIGIN_CHAIN",
      refundTo: vault,
      destinationAsset: USDT_TRON.assetId,
      recipient: TRON.address,
      recipientType: "DESTINATION_CHAIN",
      depositMode: "SIMPLE",
      amount: "50000000",
    });
    expect(r).toMatchObject({ ok: true, quote: { amountIn: "50650000", amountOut: "50000000", withdrawFee: "1000000" } });
  });

  it("with no vault yet, a dry quote's refund address is still a Sui address", async () => {
    fetchMock.mockResolvedValue(dryReply());
    await quotePayout(suiUsdcToken(), TRON, 50n * M);
    expect(isValidSuiAddress(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).refundTo)).toBe(true);
  });
});

describe("quotePayout on NEAR is unchanged", () => {
  it("from the NEAR Intents balance, refunds to it", async () => {
    fetchMock.mockResolvedValue(dryReply());
    await quotePayout(USDC_NEAR, TRON, 50n * M, "agent.near");
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body).toMatchObject({ dry: true, originAsset: USDC_NEAR.assetId, depositType: "INTENTS", refundType: "INTENTS", refundTo: "agent.near" });
    expect(body.depositMode).toBeUndefined();
  });
});
