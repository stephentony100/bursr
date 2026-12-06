import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// lib/oneclick.ts: the live quote the Sui vault would pay (mainnet only), and the
// status 1Click reports. fetch is faked: no network here, and never a live quote.

const h = vi.hoisted(() => ({ network: "testnet" as "testnet" | "mainnet" }));
vi.mock("./sui-network", async (importOriginal) => {
  const real = await importOriginal<typeof import("./sui-network")>();
  return {
    ...real,
    // Today suiNetwork() throws on mainnet; the mainnet milestone lets it through. Faked here to test both sides.
    suiNetwork: () => ({ ...real.suiNetwork(), network: h.network }),
  };
});

import { getStatus, liveQuoteFromSui, ONECLICK_MAINNET_ONLY, QuoteRequestSchema, SUI_USDC_ONECLICK } from "./oneclick";
import { suiNetwork } from "./sui-network";
import { USDT_TRON } from "./test-fixtures";

const NOW = new Date("2026-12-09T10:00:00Z");
const VAULT = `0x${"77".repeat(32)}`;
const DEPOSIT = `0x${"de".repeat(32)}`;
const TRON = "TXYZ1234567890abcdefghijklmnopqrst";
const payout = { token: USDT_TRON, address: TRON, memo: null };

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  h.network = "testnet";
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A live quote response shaped as the OpenAPI QuoteResponse (docs.near-intents.org request-a-swap-quote.md). */
function quoteResponse(over: { quote?: Record<string, unknown>; quoteRequest?: Record<string, unknown> } = {}) {
  return {
    correlationId: "c0ffee",
    timestamp: NOW.toISOString(),
    signature: "sig",
    quoteRequest: { recipient: TRON, destinationAsset: USDT_TRON.assetId, originAsset: SUI_USDC_ONECLICK, refundTo: VAULT, swapType: "EXACT_OUTPUT", ...over.quoteRequest },
    quote: {
      depositAddress: DEPOSIT,
      amountIn: "50650000",
      amountInFormatted: "50.65",
      amountInUsd: "50.65",
      minAmountIn: "50150000",
      amountOut: "50000000",
      amountOutFormatted: "50",
      amountOutUsd: "50",
      minAmountOut: "50000000",
      deadline: "2026-12-09T10:20:00.000Z",
      timeEstimate: 40,
      ...over.quote,
    },
  };
}

describe("liveQuoteFromSui", () => {
  it("is refused on testnet, before anything is asked of 1Click (1Click has no testnet)", async () => {
    expect(suiNetwork().network).toBe("testnet");
    expect(await liveQuoteFromSui({ payout, amountOut: 50_000_000n, refundTo: VAULT }, NOW)).toEqual({ ok: false, reason: ONECLICK_MAINNET_ONLY });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("on mainnet asks for EXACT_OUTPUT from Sui USDC: deposit and refund on Sui (to the vault), delivery on their chain, SIMPLE deposit, a deadline", async () => {
    h.network = "mainnet";
    fetchMock.mockResolvedValue(reply(quoteResponse()));
    const r = await liveQuoteFromSui({ payout, amountOut: 50_000_000n, refundTo: VAULT }, NOW);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://1click.chaindefuser.com/v0/quote");
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({
      dry: false,
      swapType: "EXACT_OUTPUT",
      slippageTolerance: 100,
      originAsset: "nep141:sui-c1b81ecaf27933252d31a963bc5e9458f13c18ce.omft.near",
      depositType: "ORIGIN_CHAIN",
      destinationAsset: USDT_TRON.assetId,
      amount: "50000000",
      refundTo: VAULT,
      refundType: "ORIGIN_CHAIN",
      recipient: TRON,
      recipientType: "DESTINATION_CHAIN",
      deadline: "2026-12-09T10:20:00.000Z",
      depositMode: "SIMPLE",
      quoteWaitingTimeMs: 3000,
    });

    expect(r).toEqual({
      ok: true,
      quote: {
        depositAddress: DEPOSIT,
        depositMemo: null,
        amountIn: 50_650_000n,
        minAmountIn: 50_150_000n,
        amountOut: 50_000_000n,
        deadline: "2026-12-09T10:20:00.000Z",
        echo: { recipient: TRON, destinationAsset: USDT_TRON.assetId, originAsset: SUI_USDC_ONECLICK, refundTo: VAULT, swapType: "EXACT_OUTPUT" },
        correlationId: "c0ffee",
        signature: "sig",
        timestamp: NOW.toISOString(),
        timeEstimateSec: 40,
        // The whole answer, as 1Click signed it: "Must be saved on the client side (along with the whole quote) in order to resolve any disputes".
        raw: quoteResponse(),
      },
    });
  });

  it("asks for a live quote over https only", async () => {
    h.network = "mainnet";
    process.env.ONECLICK_BASE_URL = "http://1click.example";
    try {
      expect(await liveQuoteFromSui({ payout, amountOut: 50_000_000n, refundTo: VAULT }, NOW)).toMatchObject({ ok: false });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      delete process.env.ONECLICK_BASE_URL;
    }
  });

  it("depositMode is a checked field: only SIMPLE or MEMO", () => {
    const base = QuoteRequestSchema.parse({
      dry: true, swapType: "EXACT_OUTPUT", slippageTolerance: 100, originAsset: SUI_USDC_ONECLICK, depositType: "ORIGIN_CHAIN",
      destinationAsset: USDT_TRON.assetId, amount: "1", refundTo: VAULT, refundType: "ORIGIN_CHAIN", recipient: TRON, recipientType: "DESTINATION_CHAIN",
      deadline: NOW.toISOString(), depositMode: "MEMO",
    });
    expect(base.depositMode).toBe("MEMO");
    expect(() => QuoteRequestSchema.parse({ ...base, depositMode: "OTHER" })).toThrow();
  });

  it("an answer without a deposit address or amounts is no quote", async () => {
    h.network = "mainnet";
    fetchMock.mockResolvedValue(reply(quoteResponse({ quote: { depositAddress: undefined } })));
    expect(await liveQuoteFromSui({ payout, amountOut: 50_000_000n, refundTo: VAULT }, NOW)).toMatchObject({ ok: false });
    fetchMock.mockResolvedValue(reply(quoteResponse({ quote: { amountIn: "50.65" } })));
    expect(await liveQuoteFromSui({ payout, amountOut: 50_000_000n, refundTo: VAULT }, NOW)).toMatchObject({ ok: false });
  });

  it("1Click's own error message comes through, plainly", async () => {
    h.network = "mainnet";
    fetchMock.mockResolvedValue(reply({ message: "Amount is too low for bridge" }, 400));
    expect(await liveQuoteFromSui({ payout, amountOut: 1n, refundTo: VAULT }, NOW)).toEqual({ ok: false, reason: "No price quote: Amount is too low for bridge" });
  });
});

describe("getStatus", () => {
  it("reads the status, the destination transaction and where 1Click delivered (the original request)", async () => {
    fetchMock.mockResolvedValue(
      reply({
        correlationId: "c0ffee",
        status: "SUCCESS",
        updatedAt: NOW.toISOString(),
        quoteResponse: quoteResponse(),
        swapDetails: {
          intentHashes: [],
          nearTxHashes: [],
          amountOut: "50000000",
          originChainTxHashes: [{ hash: "SuiDigest", explorerUrl: "https://suiscan.xyz" }],
          destinationChainTxHashes: [{ hash: "tronhash", explorerUrl: "https://tronscan.org" }],
        },
      }),
    );
    const s = await getStatus(DEPOSIT);
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://1click.chaindefuser.com/v0/status?depositAddress=${DEPOSIT}`);
    expect(s.status).toBe("SUCCESS");
    expect(s.swapDetails?.destinationChainTxHashes?.[0].hash).toBe("tronhash");
    expect(s.swapDetails?.amountOut).toBe("50000000");
    expect(s.quoteResponse?.quoteRequest).toMatchObject({ recipient: TRON, destinationAsset: USDT_TRON.assetId });
  });
});
