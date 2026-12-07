import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cachedRate, isRateLimited, LinqError, linqChain, linqClient, type SuiOfframpRequest, usdcUnitsCeil, usdcUnitsFromDecimal, verifyLinqSignature } from "./linq";

// Linq is mainnet only, so its Sui answers name mainnet USDC; suiNetwork() is pinned to it here
// (or made to refuse the network, as it does on mainnet before the mainnet switch).
const SUI_MAINNET_USDC = vi.hoisted(() => "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC");
const net = vi.hoisted(() => ({ refuse: false }));
vi.mock("./sui-network", () => ({
  suiNetwork: () => {
    if (net.refuse) throw new Error("The Sui edition runs on testnet only for now.");
    return { usdcType: SUI_MAINNET_USDC };
  },
}));

const USDC_STELLAR = "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const client = linqClient({ baseUrl: "https://linq.test", apiKey: "k" });

function reply(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

afterEach(() => vi.unstubAllGlobals());

describe("linq client", () => {
  it("sends the API key and reads the bank account's name", async () => {
    const f = reply(200, { accountName: "John Doe", bankName: "United Bank for Africa", accountNumber: "1234567890", bankCode: "033" });
    vi.stubGlobal("fetch", f);
    expect(await client.verifyBank("033", "1234567890")).toBe("John Doe");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://linq.test/b2b/verifybank");
    expect((init.headers as Record<string, string>)["X-API-Key"]).toBe("k");
    expect(JSON.parse(String(init.body))).toEqual({ bankCode: "033", accountNumber: "1234567890" });
  });

  it("creates a Stellar USDC cash-out and refuses an answer on another chain or asset", async () => {
    const good = { id: "o1", walletAddress: "GBQ7X2TESTADDRESSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", coinType: USDC_STELLAR, coin: "usdc", chain: "stellar", amountStableCoin: 5, amountNGN: 8275, rate: 1655, currency: "NGN", status: "initiated" };
    vi.stubGlobal("fetch", reply(201, good));
    const order = await client.createOfframp({ amountStableCoin: "5.00", bankAccount: "1234567890", bankCode: "033", bankName: "UBA", accountName: "John Doe", refundAddress: "GFEE", customerRef: "b1", idempotencyKey: "ord_1" });
    expect(order.id).toBe("o1");
    vi.stubGlobal("fetch", reply(201, { ...good, chain: "sui" }));
    await expect(client.createOfframp({ amountStableCoin: "5.00", bankAccount: "1", bankCode: "1", bankName: "x", accountName: "x", refundAddress: "G", customerRef: "b", idempotencyKey: "k" })).rejects.toThrow(/Stellar/);
    vi.stubGlobal("fetch", reply(201, { ...good, coinType: "USDC:GFAKEISSUER" }));
    await expect(client.createOfframp({ amountStableCoin: "5.00", bankAccount: "1", bankCode: "1", bankName: "x", accountName: "x", refundAddress: "G", customerRef: "b", idempotencyKey: "k" })).rejects.toThrow(/USDC/);
  });

  it("turns Linq's error message into a LinqError", async () => {
    vi.stubGlobal("fetch", reply(400, { message: "invalid bank code" }));
    await expect(client.verifyBank("999", "1234567890")).rejects.toEqual(new LinqError("invalid bank code", 400));
  });
});

describe("amounts", () => {
  it("reads Linq's decimal amounts into USDC units (7 decimals) without floats", () => {
    expect(usdcUnitsFromDecimal(1.22, 7)).toBe(12_200_000n);
    expect(usdcUnitsFromDecimal(50, 7)).toBe(500_000_000n);
    expect(usdcUnitsFromDecimal("0.1", 7)).toBe(1_000_000n);
    expect(() => usdcUnitsFromDecimal(1e-8, 7)).toThrow();
  });
});

describe("webhook signature", () => {
  it("accepts Linq's sha256= HMAC of the raw body and nothing else", () => {
    const body = '{"event":"order.completed","orderId":"o1"}';
    const sig = "sha256=" + createHmac("sha256", "whsec").update(body).digest("hex");
    expect(verifyLinqSignature(body, sig, "whsec")).toBe(true);
    expect(verifyLinqSignature(body + " ", sig, "whsec")).toBe(false);
    expect(verifyLinqSignature(body, sig, "other")).toBe(false);
    expect(verifyLinqSignature(body, null, "whsec")).toBe(false);
  });
});

describe("naira in (B2B onramp)", () => {
  it("registers a business's person and submits their NIN once", async () => {
    const f = reply(200, { customerRef: "b1", verified: false, created: true });
    vi.stubGlobal("fetch", f);
    expect(await client.provisionCustomer({ customerRef: "b1", firstName: "Ada", lastName: "Obi", email: "ada@shop.ng", phone: "08012345678" })).toEqual({ verified: false });
    expect(JSON.parse(String((f.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ customerRef: "b1", firstName: "Ada", lastName: "Obi", email: "ada@shop.ng", phone: "08012345678" });
    vi.stubGlobal("fetch", reply(200, { customerRef: "b1", verified: true, status: "verified" }));
    expect(await client.submitKyc("b1", "12345678901")).toBe(true);
  });

  it("reads the onramp rate (a bare number) and creates a USDC-on-Stellar onramp order", async () => {
    vi.stubGlobal("fetch", reply(200, 1356.15));
    expect(await client.onrampRate()).toBe(1356.15);
    const f = reply(200, { orderId: "on_1", customerRef: "b1", accountNumber: "9876543210", bankName: "Wema Bank", amountNgn: 8136.9, amountStableCoin: 6, fee: 50, expiresAt: "2026-10-01T02:38:40Z", status: "awaiting payment", accountName: "Linq Onramp Payment" });
    vi.stubGlobal("fetch", f);
    const o = await client.createOnramp({ customerRef: "b1", amountStableCoin: "6.00", walletAddress: "GFEE", rate: 1356.15 });
    expect(o.orderId).toBe("on_1");
    expect(JSON.parse(String((f.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ customerRef: "b1", amountStableCoin: 6, currency: "NGN", walletAddress: "GFEE", rate: 1356.15, coin: { stellar: true } });
  });

  it("reads an onramp order's status", async () => {
    const f = reply(200, { orderId: "on_1", customerRef: "b1", status: "completed", amount: 6, amountNgn: 8136.9 });
    vi.stubGlobal("fetch", f);
    expect((await client.onrampStatus("b1", "on_1")).status).toBe("completed");
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe("https://linq.test/b2b/onramp/status?customerRef=b1&orderId=on_1");
  });
});

describe("Linq rates", () => {
  it("asks once, reuses the answer for 30 seconds, and stands in an earlier answer when Linq says to wait", async () => {
    let t = 1_000_000;
    let calls = 0;
    const key = `test-${Math.random()}`;
    const fetchRate = async () => {
      calls++;
      if (calls > 1) throw new LinqError("Rate limit exceeded. Please wait before fetching rate again.", 429);
      return 1538.92;
    };
    expect(await cachedRate(key, fetchRate, () => t)).toBe(1538.92);
    t += 10_000;
    expect(await cachedRate(key, fetchRate, () => t)).toBe(1538.92);
    expect(calls).toBe(1);
    t += 40_000; // stale: asks again, gets 429, uses the earlier answer
    expect(await cachedRate(key, fetchRate, () => t)).toBe(1538.92);
    expect(calls).toBe(2);
    t += 10 * 60_000; // too old to stand in
    await expect(cachedRate(key, fetchRate, () => t)).rejects.toThrow(/Rate limit/);
  });
});

describe("cash-out on Sui", () => {
  const VAULT = "0x" + "ab".repeat(32);
  const DEPOSIT = "0x" + "4c".repeat(32);
  const bank = { bankAccount: "1234567890", bankCode: "033", bankName: "UBA", accountName: "John Doe", customerRef: "b1" };
  const good = { id: "s1", walletAddress: DEPOSIT, coinType: SUI_MAINNET_USDC, coin: "usdc", chain: "sui", amountStableCoin: 3.03, amountNGN: 5000, rate: 1650.5, currency: "NGN", status: "initiated", depositDigest: null };
  const sent = (f: ReturnType<typeof reply>) => JSON.parse(String((f.mock.calls[0] as unknown as [string, RequestInit])[1].body));
  const ask = (over: Record<string, unknown> = {}) => client.createOfframp({ chain: "sui", amount: { ngnKobo: 500_000n }, ...bank, refundAddress: VAULT, idempotencyKey: "pay_1", ...over } as SuiOfframpRequest);

  it("asks for exactly the naira the person gets: chain sui, coin usdc, the vault as refund address, no manual deposit", async () => {
    const f = reply(201, good);
    vi.stubGlobal("fetch", f);
    const o = await ask();
    expect(sent(f)).toEqual({ amountNGN: 5000, chain: "sui", coin: "usdc", bankAccount: "1234567890", bankCode: "033", bankName: "UBA", accountName: "John Doe", currency: "NGN", manualDeposit: false, refundAddress: VAULT, customerRef: "b1", idempotencyKey: "sui:pay_1" });
    expect(o).toMatchObject({ id: "s1", walletAddress: DEPOSIT, usdcUnits: 3_030_000n, ngnKobo: 500_000n });
  });

  it("sends kobo as naira and kobo, and no USDC amount", async () => {
    const f = reply(201, { ...good, amountNGN: "1234.56", amountStableCoin: 0.75 });
    vi.stubGlobal("fetch", f);
    await ask({ amount: { ngnKobo: 123_456n } });
    expect(sent(f).amountNGN).toBe(1234.56);
    expect(sent(f)).not.toHaveProperty("amountStableCoin");
  });

  it("asks for an exact USDC amount (whole cents) and only that", async () => {
    const f = reply(201, { ...good, amountStableCoin: "5.00", amountNGN: 8252.5 });
    vi.stubGlobal("fetch", f);
    const o = await ask({ amount: { usdcUnits: 5_000_000n } });
    expect(sent(f)).toMatchObject({ amountStableCoin: 5, chain: "sui", coin: "usdc", manualDeposit: false });
    expect(sent(f)).not.toHaveProperty("amountNGN");
    expect(o.usdcUnits).toBe(5_000_000n);
    expect(o.ngnKobo).toBe(825_250n);
    // Linq's naira for a USDC amount (USDC times its rate) is shown rounded down to the kobo.
    vi.stubGlobal("fetch", reply(201, { ...good, amountStableCoin: 5, amountNGN: 8252.4567 }));
    expect((await ask({ amount: { usdcUnits: 5_000_000n } })).ngnKobo).toBe(825_245n);
    // Linq answering with another USDC amount than asked is refused.
    vi.stubGlobal("fetch", reply(201, { ...good, amountStableCoin: 5.01 }));
    await expect(ask({ amount: { usdcUnits: 5_000_000n } })).rejects.toThrow(/Nothing was sent/);
  });

  it("refuses a bad request before asking Linq", async () => {
    const f = reply(201, good);
    vi.stubGlobal("fetch", f);
    await expect(ask({ refundAddress: "GFEE" })).rejects.toThrow(LinqError);
    await expect(ask({ idempotencyKey: "" })).rejects.toThrow(LinqError);
    await expect(ask({ amount: { ngnKobo: 0n } })).rejects.toThrow(LinqError);
    await expect(ask({ amount: { usdcUnits: -1_000_000n } })).rejects.toThrow(LinqError);
    await expect(ask({ amount: { usdcUnits: 5_000_001n } })).rejects.toThrow(/cents/);
    await expect(ask({ amount: { usdcUnits: 5_000_000n, ngnKobo: 1n } })).rejects.toThrow(LinqError);
    await expect(ask({ amount: {} })).rejects.toThrow(LinqError);
    expect(f).not.toHaveBeenCalled();
  });

  it("refuses an answer on another chain, in another coin, to a non-Sui address, or for other naira", async () => {
    for (const bad of [
      { chain: "stellar" },
      { chain: "usdsui" },
      { chain: undefined },
      { coinType: "0x2::sui::SUI" },
      { coinType: "0x44f8::usdsui::USDSUI" },
      { coinType: "not a type" },
      { walletAddress: "GBQ7X2TESTADDRESSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
      { walletAddress: "0x1234" },
      { amountNGN: 4999.99 },
      { amountNGN: "5000.001" },
      { amountNGN: 5000.001 },
      { amountStableCoin: 0 },
      { amountStableCoin: "-3" },
    ]) {
      vi.stubGlobal("fetch", reply(201, { ...good, ...bad }));
      await expect(ask(), JSON.stringify(bad)).rejects.toThrow(LinqError);
    }
  });

  it("refuses an answer that names another bank account than asked, and takes one that names the same", async () => {
    for (const bad of [{ bankAccount: "1234567891" }, { bankCode: "058" }, { bankAccount: 1234567899 }]) {
      vi.stubGlobal("fetch", reply(201, { ...good, ...bad }));
      await expect(ask(), JSON.stringify(bad)).rejects.toThrow(/different bank account/);
    }
    vi.stubGlobal("fetch", reply(201, { ...good, bankAccount: "1234567890", bankCode: "033" }));
    expect(await ask()).toMatchObject({ id: "s1", bankAccount: "1234567890", bankCode: "033" });
    // No bank in the answer (Linq's documented reply): nothing to compare.
    vi.stubGlobal("fetch", reply(201, good));
    expect((await ask()).id).toBe("s1");
  });

  it("asks nothing of Linq when this build can't name Sui's USDC (no order left behind)", async () => {
    const f = reply(201, good);
    vi.stubGlobal("fetch", f);
    net.refuse = true;
    try {
      await expect(ask()).rejects.toThrow(/testnet only/);
    } finally {
      net.refuse = false;
    }
    expect(f).not.toHaveBeenCalled();
  });

  it("never pays an order that isn't waiting for its money (an old key brings back the original order)", async () => {
    for (const status of ["timeout: no deposit received", "processing: in bank queue", "disbursed", "failed", "Settled in treasury"]) {
      vi.stubGlobal("fetch", reply(201, { ...good, status }));
      const e = await ask().catch((x: unknown) => x);
      expect(e, status).toBeInstanceOf(LinqError);
      expect((e as LinqError).status, status).toBe(409);
      expect((e as LinqError).message).toMatch(/expired/);
    }
  });

  it("reads exact naira to the kobo, written either way", async () => {
    vi.stubGlobal("fetch", reply(201, { ...good, amountNGN: "5000.00" }));
    expect((await ask()).ngnKobo).toBe(500_000n);
  });

  it("refuses USDC far above the naira at Linq's own rate", async () => {
    // ₦5,000 at ₦1,650.5 is $3.029386 (rounded up), and Linq asks $3.03; allowed: up to a cent above, $3.039386.
    vi.stubGlobal("fetch", reply(201, { ...good, amountStableCoin: 3.039386 }));
    expect((await ask()).usdcUnits).toBe(3_039_386n);
    for (const bad of [{ amountStableCoin: 3.039387 }, { amountStableCoin: 3.04 }, { amountStableCoin: 30.3 }, { rate: 0 }, { rate: "abc" }, { rate: 16505 }]) {
      vi.stubGlobal("fetch", reply(201, { ...good, ...bad }));
      await expect(ask(), JSON.stringify(bad)).rejects.toThrow(LinqError);
    }
  });

  it("gives the deposit address in Sui's usual form", async () => {
    vi.stubGlobal("fetch", reply(201, { ...good, walletAddress: "0x" + "4C".repeat(32) }));
    expect((await ask()).walletAddress).toBe(DEPOSIT);
  });

  it("reads the coin type however Linq spells the address", async () => {
    vi.stubGlobal("fetch", reply(201, { ...good, coinType: "0x" + SUI_MAINNET_USDC.slice(2, 66).toUpperCase() + "::usdc::USDC" }));
    expect((await ask()).id).toBe("s1");
  });

  it("makes one call: no Stellar trustline check on Sui", async () => {
    const f = reply(201, good);
    vi.stubGlobal("fetch", f);
    await ask();
    expect(f).toHaveBeenCalledTimes(1);
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe("https://linq.test/b2b/offramp");
  });
});

describe("USDC units, rounded up", () => {
  it("never rounds a deposit down", () => {
    expect(usdcUnitsCeil(3.03, 6)).toBe(3_030_000n);
    expect(usdcUnitsCeil("3.03", 6)).toBe(3_030_000n);
    expect(usdcUnitsCeil("3.0300001", 6)).toBe(3_030_001n);
    expect(usdcUnitsCeil(0.1 + 0.2, 6)).toBe(300_001n); // 0.30000000000000004: never less than what Linq wrote
    expect(usdcUnitsCeil("7", 6)).toBe(7_000_000n);
    expect(usdcUnitsCeil(" 12.5 ", 6)).toBe(12_500_000n);
  });

  it("refuses what isn't a plain decimal", () => {
    for (const v of ["", "abc", "-1", "1e3", "1.2.3", ".5", 1e-7, Number.NaN, Number.POSITIVE_INFINITY, -2]) expect(() => usdcUnitsCeil(v, 6), String(v)).toThrow(LinqError);
  });
});

describe("Linq chain names", () => {
  it("reads sui and Linq's webhook name usdsui as Sui", () => {
    expect(linqChain("sui")).toBe("sui");
    expect(linqChain("usdsui")).toBe("sui");
    expect(linqChain("stellar")).toBe("stellar");
    expect(linqChain("base")).toBeNull();
    expect(linqChain(undefined)).toBeNull();
  });
});

describe("Linq's order limit", () => {
  it("tells a 429 apart so callers can wait and try again", () => {
    expect(isRateLimited(new LinqError("Too many requests", 429))).toBe(true);
    expect(isRateLimited(new LinqError("invalid bank code", 400))).toBe(false);
    expect(isRateLimited(new Error("429"))).toBe(false);
    expect(isRateLimited(null)).toBe(false);
  });

  it("keeps Linq's 429 on an order answer", async () => {
    vi.stubGlobal("fetch", reply(429, { message: "Too many orders" }));
    const e = await client.createOfframp({ chain: "sui", amount: { ngnKobo: 500_000n }, bankAccount: "1", bankCode: "1", bankName: "x", accountName: "x", customerRef: "b", refundAddress: "0x" + "ab".repeat(32), idempotencyKey: "k" }).catch((x: unknown) => x);
    expect(isRateLimited(e)).toBe(true);
  });
});
