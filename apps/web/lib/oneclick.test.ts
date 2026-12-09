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

import { getStatus, liveQuoteFromSui, ONECLICK_MAINNET_ONLY, onSuiMainnet, quoteStellarToSui, QuoteRequestSchema, STELLAR_USDC_ONECLICK, SUI_USDC_ONECLICK } from "./oneclick";
import { resetSuiNetworkCache, setMainnetDeployForTests, suiNetwork } from "./sui-network";
import { USDT_TRON } from "./test-fixtures";

// Mainnet tests (the switch on) stand in for a locked mainnet.json naming 0xabab…: settings may only repeat its ids.
beforeEach(() => setMainnetDeployForTests({ packageId: `0x${"ab".repeat(32)}`, originalPackageId: `0x${"ab".repeat(32)}` }));
afterEach(() => resetSuiNetworkCache());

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

describe("quoteStellarToSui (naira in for a Sui wallet)", () => {
  const FEE = "GBURSRFEEACCOUNTXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
  const STELLAR_DEP = "GDEPOSITADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
  const stellarQuote = (quote: Record<string, unknown> = {}) => ({
    correlationId: "c1",
    timestamp: NOW.toISOString(),
    signature: "ed25519:sig",
    quoteRequest: { recipient: VAULT, destinationAsset: SUI_USDC_ONECLICK, originAsset: STELLAR_USDC_ONECLICK, refundTo: FEE, swapType: "EXACT_INPUT", depositMode: "MEMO" },
    quote: { depositAddress: STELLAR_DEP, depositMemo: "12345", amountIn: "306000000", amountInFormatted: "30.6", amountOut: "30550000", minAmountOut: "30245000", deadline: "2026-12-09T10:20:00.000Z", timeEstimate: 52, ...quote },
  });

  it("the Stellar USDC id is the one 1Click lists (GET /v0/tokens, 8 Dec 2026)", () => {
    expect(STELLAR_USDC_ONECLICK).toBe("nep245:v2_1.omni.hot.tg:1100_111bzQBB65GxAPAVoxqmMcgYo5oS3txhqs1Uh1cgahKQUeTUq1TJu");
  });

  it("a live quote is refused on testnet, before anything is asked of 1Click", async () => {
    expect(await quoteStellarToSui({ dry: false, amountIn: 306_000_000n, recipient: VAULT, refundTo: FEE }, NOW)).toEqual({ ok: false, reason: ONECLICK_MAINNET_ONLY });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a dry quote (the price shown first) asks EXACT_INPUT Stellar USDC → Sui USDC, to the vault, refunds to the fee account, MEMO deposit", async () => {
    fetchMock.mockResolvedValue(reply(stellarQuote({ depositAddress: undefined, depositMemo: undefined, deadline: undefined })));
    const r = await quoteStellarToSui({ dry: true, amountIn: 306_000_000n, recipient: VAULT, refundTo: FEE }, NOW);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body).toEqual({
      dry: true,
      swapType: "EXACT_INPUT",
      slippageTolerance: 100,
      originAsset: STELLAR_USDC_ONECLICK,
      depositType: "ORIGIN_CHAIN",
      destinationAsset: SUI_USDC_ONECLICK,
      amount: "306000000",
      refundTo: FEE,
      refundType: "ORIGIN_CHAIN",
      recipient: VAULT,
      recipientType: "DESTINATION_CHAIN",
      deadline: "2026-12-09T10:20:00.000Z",
      depositMode: "MEMO",
      quoteWaitingTimeMs: 3000,
    });
    expect(r).toMatchObject({ ok: true, quote: { depositAddress: null, amountIn: 306_000_000n, amountOut: 30_550_000n, minAmountOut: 30_245_000n, deadline: null } });
  });

  it("on mainnet a live quote keeps the deposit address, its memo, the signature and the whole answer", async () => {
    h.network = "mainnet";
    fetchMock.mockResolvedValue(reply(stellarQuote()));
    const r = await quoteStellarToSui({ dry: false, amountIn: 306_000_000n, recipient: VAULT, refundTo: FEE }, NOW);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ dry: false, depositMode: "MEMO" });
    expect(r).toMatchObject({ ok: true, quote: { depositAddress: STELLAR_DEP, depositMemo: "12345", signature: "ed25519:sig", deadline: "2026-12-09T10:20:00.000Z", raw: stellarQuote() } });
  });

  it("a live answer with no deposit address, or an error, is no quote", async () => {
    h.network = "mainnet";
    fetchMock.mockResolvedValueOnce(reply(stellarQuote({ depositAddress: undefined })));
    expect(await quoteStellarToSui({ dry: false, amountIn: 1n, recipient: VAULT, refundTo: FEE }, NOW)).toMatchObject({ ok: false });
    fetchMock.mockResolvedValueOnce(reply({ message: "Quoting for this pair is not available" }, 400));
    expect(await quoteStellarToSui({ dry: false, amountIn: 1n, recipient: VAULT, refundTo: FEE }, NOW)).toEqual({ ok: false, reason: "No price quote: Quoting for this pair is not available" });
  });
});

describe("the mainnet guard with a real mainnet value (the mainnet switch)", () => {
  afterEach(() => vi.unstubAllEnvs());
  const mainnetEnv = (flag: string) => {
    vi.stubEnv("SUI_NETWORK", "mainnet");
    vi.stubEnv("SUI_ALLOW_MAINNET", flag);
    vi.stubEnv("SUI_VAULT_PACKAGE_ID", "0x" + "ab".repeat(32));
    vi.stubEnv("ONECLICK_BASE_URL", "https://1click.example");
  };

  it("SUI_NETWORK=mainnet without the switch: the real network refuses, so no live quote and nothing asked of 1Click", async () => {
    mainnetEnv("0");
    h.network = "mainnet"; // even where a caller would want mainnet, the real suiNetwork() underneath refuses
    expect(onSuiMainnet()).toBe(false);
    expect(await liveQuoteFromSui({ payout, amountOut: 1_000_000n, refundTo: VAULT }, NOW)).toEqual({ ok: false, reason: ONECLICK_MAINNET_ONLY });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("with the switch on, mainnet is mainnet: the live quote is asked for", async () => {
    mainnetEnv("1");
    h.network = "mainnet";
    expect(onSuiMainnet()).toBe(true);
    fetchMock.mockRejectedValue(new Error("offline"));
    const r = await liveQuoteFromSui({ payout, amountOut: 1_000_000n, refundTo: VAULT }, NOW);
    expect(r.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalled();
  });
});
