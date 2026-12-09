import { describe, expect, it } from "vitest";
import { isValidSuiAddress } from "@mysten/sui/utils";
import { formatNgn, isSuiPracticeOrderId, makeLinqRamp, makePracticeRamp, makeSuiPracticeRamp, ngnFor, PRACTICE_KOBO_PER_USD, practiceRamp, RampError, type RampProvider } from "./ramp";

describe("naira amounts", () => {
  it("rounds in Bursr's disfavour: the owner pays at most, and receives at least, the exact amount less a kobo", () => {
    // $1.000001 at ₦1,600: ₦1,600.0016 → pays ₦1,600.01, receives ₦1,600.00
    expect(ngnFor(1_000_001n, 160_000n, "on")).toBe(160_001n);
    expect(ngnFor(1_000_001n, 160_000n, "off")).toBe(160_000n);
    expect(ngnFor(25_000_000n, 160_000n, "on")).toBe(4_000_000n);
  });

  it("shows naira with commas and kobo", () => {
    expect(formatNgn(4_000_000n)).toBe("₦40,000.00");
    expect(formatNgn(160_001n)).toBe("₦1,600.01");
    expect(formatNgn(5n)).toBe("₦0.05");
  });
});

describe("practice ramp", () => {
  it("quotes at the practice rate", async () => {
    const q = await practiceRamp.quote("on", 10_000_000n);
    expect(q.koboPerUsd).toBe(PRACTICE_KOBO_PER_USD);
    expect(q.ngnKobo).toBe(1_600_000n);
  });

  it("gives practice bank details with the order as reference", async () => {
    const r = await practiceRamp.startOnRamp({ orderId: "ord_1", usdMicros: 10_000_000n, ngnKobo: 1_600_000n, deliverTo: "CVAULT", customerRef: "b1" });
    expect(r.bankName).toMatch(/practice/i);
    expect(r.reference).toBe("ord_1");
  });

  it("checks a Nigerian account number before looking up the name", async () => {
    await expect(practiceRamp.accountName("000", "123")).rejects.toBeInstanceOf(RampError);
    await expect(practiceRamp.accountName("000", "0123456789")).resolves.toMatch(/practice/i);
  });

  it("refuses amounts outside the practice range", async () => {
    await expect(practiceRamp.quote("on", 0n)).rejects.toBeInstanceOf(RampError);
    await expect(practiceRamp.quote("on", 101_000_000n)).rejects.toBeInstanceOf(RampError);
  });
});

describe("Linq ramp", () => {
  const order = { id: "lq_1", walletAddress: "GDEPOSIT", coinType: "USDC:GA5Z", chain: "stellar", amountStableCoin: 5, amountNGN: 8275.5, rate: 1655.1, status: "initiated" };
  const fake = {
    rate: async () => 1655.1,
    verifyBank: async () => "John Doe",
    createOfframp: async (r: { amountStableCoin: string; idempotencyKey: string; refundAddress: string }) => ({ ...order, seen: r }),
    status: async () => ({ id: "lq_1", status: "disbursed" }),
    onrampRate: async () => 1356.15,
    createOnramp: async (r: { walletAddress: string; rate: number; amountStableCoin: string; customerRef: string }) => ({ orderId: "on_1", accountNumber: "9876543210", bankName: "Wema Bank", accountName: "Linq Onramp Payment", amountNgn: 8136.9, amountStableCoin: Number(r.amountStableCoin), fee: 50, expiresAt: "2026-12-01T10:00:00Z", status: "awaiting payment", seen: r }),
    trustsUsdc: async () => true,
  };
  const linq = makeLinqRamp(fake as never);

  it("quotes naira in at Linq's onramp rate and returns Linq's bank details and locked amounts", async () => {
    expect((await linq.quote("on", 6_000_000n)).koboPerUsd).toBe(135_615n);
    const r = await linq.startOnRamp({ orderId: "ord_9", usdMicros: 6_000_000n, ngnKobo: 0n, deliverTo: "GFEE", customerRef: "b1" });
    expect(r).toMatchObject({ bankName: "Wema Bank", accountNumber: "9876543210", providerOrderId: "on_1", ngnKobo: 813_690n, feeKobo: 5_000n });
    expect(r.expiresAt?.toISOString()).toBe("2026-12-01T10:00:00.000Z");
  });

  it("asks for whole cents and reads Linq's locked amounts back", async () => {
    await expect(linq.quote("off", 5_000_001n)).rejects.toThrow(/cents/);
    const bank = { bankCode: "033", bankName: "UBA", accountNumber: "1234567890", accountName: "John Doe" };
    const placed = await linq.startOffRamp({ orderId: "ord_1", usdMicros: 5_000_000n, ngnKobo: 0n, bank, customerRef: "b1", refundAddress: "GFEE" });
    expect(placed).toEqual({ depositAddress: "GDEPOSIT", providerOrderId: "lq_1", usdMicros: 5_000_000n, ngnKobo: 827_550n, koboPerUsd: 165_510n });
  });

  it("is a Stellar provider unless told otherwise, and refuses a Sui order or exact naira there", async () => {
    expect(linq.chain).toBe("stellar");
    let sunk = 0;
    const practice = makePracticeRamp(() => (sunk++, "0xsink"), "sui");
    await expect(practice.startOffRamp({ orderId: "o", usdMicros: 1_000_000n, ngnKobo: 160_000n, bank: { bankCode: "000", bankName: "P", accountNumber: "0123456789", accountName: "A" }, customerRef: "b", refundAddress: "GFEE", exactNgn: true })).rejects.toBeInstanceOf(RampError);
    expect(sunk).toBe(0);
    const bank = { bankCode: "033", bankName: "UBA", accountNumber: "1234567890", accountName: "John Doe" };
    await expect(linq.startOffRamp({ orderId: "ord_1", usdMicros: 5_000_000n, ngnKobo: 0n, bank, customerRef: "b1", refundAddress: "GFEE", chain: "sui" })).rejects.toBeInstanceOf(RampError);
    await expect(linq.startOffRamp({ orderId: "ord_1", usdMicros: 5_000_000n, ngnKobo: 800_000n, bank, customerRef: "b1", refundAddress: "GFEE", exactNgn: true })).rejects.toBeInstanceOf(RampError);
  });
});

describe("Linq ramp on Sui", () => {
  const VAULT = "0x" + "ab".repeat(32);
  const DEPOSIT = "0x" + "4c".repeat(32);
  const bank = { bankCode: "033", bankName: "UBA", accountNumber: "1234567890", accountName: "John Doe" };
  function fakeLinq() {
    const seen: unknown[] = [];
    const fake = {
      rate: async () => 1650.5,
      verifyBank: async () => "John Doe",
      createOfframp: async (r: { amount: { ngnKobo?: bigint; usdcUnits?: bigint } }) => {
        seen.push(r);
        return { id: "s1", walletAddress: DEPOSIT, coinType: "0xdba3::usdc::USDC", chain: "sui", amountStableCoin: 3.03, amountNGN: 5000, rate: 1650.5, status: "initiated", usdcUnits: 3_030_000n, ngnKobo: r.amount.ngnKobo ?? 825_250n };
      },
    };
    return { seen, ramp: makeLinqRamp(fake as never, "sui") };
  }

  it("asks for the exact naira and the vault as refund address, and returns the USDC to send", async () => {
    const { seen, ramp } = fakeLinq();
    expect(ramp.chain).toBe("sui");
    const placed = await ramp.startOffRamp({ orderId: "pay_1", usdMicros: 0n, ngnKobo: 500_000n, bank, customerRef: "b1", refundAddress: VAULT, chain: "sui", exactNgn: true });
    expect(seen[0]).toEqual({ chain: "sui", amount: { ngnKobo: 500_000n }, bankAccount: "1234567890", bankCode: "033", bankName: "UBA", accountName: "John Doe", refundAddress: VAULT, customerRef: "b1", idempotencyKey: "pay_1" });
    expect(placed).toEqual({ depositAddress: DEPOSIT, providerOrderId: "s1", usdMicros: 3_030_000n, ngnKobo: 500_000n, koboPerUsd: 165_050n });
  });

  it("asks for an exact USDC amount when not paying exact naira (the provider's chain by default)", async () => {
    const { seen, ramp } = fakeLinq();
    await ramp.startOffRamp({ orderId: "out_1", usdMicros: 5_000_000n, ngnKobo: 0n, bank, customerRef: "b1", refundAddress: VAULT });
    expect(seen[0]).toMatchObject({ chain: "sui", amount: { usdcUnits: 5_000_000n }, idempotencyKey: "out_1" });
    await expect(ramp.startOffRamp({ orderId: "out_2", usdMicros: 5_000_001n, ngnKobo: 0n, bank, customerRef: "b1", refundAddress: VAULT })).rejects.toThrow(/cents/);
  });

  it("refuses a Stellar order or exact naira of nothing", async () => {
    const { seen, ramp } = fakeLinq();
    await expect(ramp.startOffRamp({ orderId: "x", usdMicros: 5_000_000n, ngnKobo: 0n, bank, customerRef: "b1", refundAddress: VAULT, chain: "stellar" })).rejects.toBeInstanceOf(RampError);
    await expect(ramp.startOffRamp({ orderId: "x", usdMicros: 0n, ngnKobo: 0n, bank, customerRef: "b1", refundAddress: VAULT, exactNgn: true })).rejects.toBeInstanceOf(RampError);
    expect(seen).toEqual([]);
  });
});

describe("Sui practice provider (testnet): a made-up Linq order, held to the real order's checks", () => {
  const VAULT = "0x" + "ab".repeat(32);
  const STAND_IN = "0x" + "5e".repeat(32);
  const bank = { bankCode: "058", bankName: "GTBank", accountNumber: "0123456789", accountName: "KEMI ADE" };
  const req = (over: Partial<Parameters<RampProvider["startOffRamp"]>[0]> = {}) => ({ orderId: "item1:linq:058:0123456789:n500000", usdMicros: 0n, ngnKobo: 500_000n, bank, customerRef: "main", refundAddress: VAULT, chain: "sui" as const, exactNgn: true, ...over });

  it("exact naira costs Linq's ceil(naira / rate) to the cent, paid to Bursr's stand-in, for the bank asked", async () => {
    const p = makeSuiPracticeRamp(() => STAND_IN);
    expect(p).toMatchObject({ name: "practice", chain: "sui" });
    const o = await p.startOffRamp(req());
    // ₦5,000 at ₦1,600 per $1 is $3.125: $3.13, rounded up to the cent as Linq does.
    expect(o).toMatchObject({ depositAddress: STAND_IN, usdMicros: 3_130_000n, ngnKobo: 500_000n, koboPerUsd: PRACTICE_KOBO_PER_USD, bank: { bankCode: "058", accountNumber: "0123456789" } });
    expect(o.providerOrderId).toMatch(/^practice-[0-9a-f]{24}$/);
    expect(isSuiPracticeOrderId(o.providerOrderId)).toBe(true);
    // The checks Tasks 3 and 4 run on any order: a Sui address, the naira asked for, their bank.
    expect(isValidSuiAddress(o.depositAddress)).toBe(true);
    // The same key brings back the same order (as Linq's idempotency key does); another key, another order.
    expect((await p.startOffRamp(req())).providerOrderId).toBe(o.providerOrderId);
    expect((await p.startOffRamp(req({ orderId: "item1:linq:058:0123456789:n600000", ngnKobo: 600_000n }))).providerOrderId).not.toBe(o.providerOrderId);
  });

  it("exact dollars in whole cents, with the naira at the practice rate (rounded down)", async () => {
    const p = makeSuiPracticeRamp(() => STAND_IN);
    expect(await p.startOffRamp(req({ exactNgn: false, ngnKobo: 0n, usdMicros: 5_000_000n }))).toMatchObject({ usdMicros: 5_000_000n, ngnKobo: 800_000n });
    await expect(p.startOffRamp(req({ exactNgn: false, ngnKobo: 0n, usdMicros: 5_000_001n }))).rejects.toThrow(/cents/);
  });

  it("refuses what a real order would, before anything is paid: zero, over $100, a Stellar refund address, another chain", async () => {
    let asked = 0;
    const p = makeSuiPracticeRamp(() => (asked++, STAND_IN));
    await expect(p.startOffRamp(req({ ngnKobo: 0n }))).rejects.toBeInstanceOf(RampError);
    await expect(p.startOffRamp(req({ ngnKobo: 16_000_100n }))).rejects.toThrow(/up to \$100/); // ₦160,001 is $100.01
    await expect(p.startOffRamp(req({ refundAddress: "GFEE" }))).rejects.toBeInstanceOf(RampError);
    await expect(p.startOffRamp(req({ orderId: "" }))).rejects.toBeInstanceOf(RampError);
    await expect(p.startOffRamp(req({ chain: "stellar" }))).rejects.toBeInstanceOf(RampError);
    expect(asked).toBe(0);
  });

  it("a stand-in address that isn't a Sui address is refused by the same answer check as Linq's", async () => {
    const p = makeSuiPracticeRamp(() => "GNOTSUI");
    await expect(p.startOffRamp(req())).rejects.toThrow(/isn't a Sui address/);
  });

  it("quotes, practice bank details for naira in, and any 10-digit account, like the Stellar practice", async () => {
    const p = makeSuiPracticeRamp(() => STAND_IN);
    expect(await p.quote("on", 1_000_000n)).toMatchObject({ ngnKobo: 160_000n, koboPerUsd: PRACTICE_KOBO_PER_USD });
    await expect(p.quote("on", 100_000_001n)).rejects.toThrow(/up to \$100/);
    expect(await p.startOnRamp({ orderId: "r1", usdMicros: 1_000_000n, ngnKobo: 160_000n, deliverTo: VAULT, customerRef: "main" })).toMatchObject({ bankName: "Practice Bank (no real money)", reference: "r1", providerOrderId: null });
    await expect(p.accountName("058", "0123456789")).resolves.toMatch(/practice/i);
    await expect(p.accountName("058", "123")).rejects.toThrow(/10 digits/);
    expect(p.orderStatus).toBeUndefined();
  });
});
