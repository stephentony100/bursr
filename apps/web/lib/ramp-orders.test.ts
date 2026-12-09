import { afterEach, describe, expect, it, vi } from "vitest";
import { linqOnrampStatusToOrder, linqStatusToOrder, rampProvider } from "./ramp-orders";

describe("Linq status words", () => {
  it("maps Linq's order statuses and webhook events to Bursr's", () => {
    expect(linqStatusToOrder("disbursed")).toBe("done");
    expect(linqStatusToOrder("Settled in treasury")).toBe("done");
    expect(linqStatusToOrder("", "order.completed")).toBe("done");
    expect(linqStatusToOrder("timeout: no deposit received")).toBe("failed");
    expect(linqStatusToOrder("failed")).toBe("failed");
    expect(linqStatusToOrder("", "order.failed")).toBe("failed");
    expect(linqStatusToOrder("processing: in bank queue")).toBe("paying");
    expect(linqStatusToOrder("processing: wallet worker on it..")).toBe("paying");
    expect(linqStatusToOrder("initiated")).toBe("paying");
    expect(linqStatusToOrder("", "order.processing")).toBe("paying");
    expect(linqStatusToOrder("something new")).toBeNull();
  });
});

describe("Linq naira-in status words", () => {
  it("treats only `completed` as delivered", () => {
    expect(linqOnrampStatusToOrder("completed")).toBe("done");
    expect(linqOnrampStatusToOrder("", "order.completed")).toBe("done");
    expect(linqOnrampStatusToOrder("crypto confirmed")).toBe("paying");
    expect(linqOnrampStatusToOrder("fiat received")).toBe("paying");
    expect(linqOnrampStatusToOrder("awaiting payment")).toBeNull();
    expect(linqOnrampStatusToOrder("expired")).toBe("failed");
    expect(linqOnrampStatusToOrder("fiat refunded")).toBe("failed");
    expect(linqOnrampStatusToOrder("", "order.failed")).toBe("failed");
  });
});

describe("which naira provider this build uses", () => {
  afterEach(() => vi.unstubAllEnvs());
  const live = (chain: string, env: Record<string, string>) => {
    vi.stubEnv("BURSAR_MODE", "live");
    vi.stubEnv("BURSR_CHAIN", chain);
    vi.stubEnv("LINQ_BASE_URL", "https://linq.test");
    vi.stubEnv("LINQ_API_KEY", "k");
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  };

  it("Sui mainnet with the mainnet switch and LINQ_MODE=live: Linq, for Sui orders", () => {
    live("sui", { SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "1", LINQ_MODE: "live" });
    const p = rampProvider();
    expect(p?.name).toBe("linq");
    expect(p?.chain).toBe("sui");
  });

  it("Sui mainnet without the mainnet switch: never Linq (no real money), and never practice", () => {
    live("sui", { SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "0", LINQ_MODE: "live" });
    expect(rampProvider()).toBeNull();
    live("sui", { SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "1", LINQ_MODE: "practice" });
    expect(rampProvider()).toBeNull();
  });

  it("Sui mainnet without Linq's keys or not live: none (practice is testnet only)", () => {
    live("sui", { SUI_NETWORK: "mainnet", LINQ_MODE: "live", LINQ_API_KEY: "" });
    expect(rampProvider()).toBeNull();
    live("sui", { SUI_NETWORK: "mainnet", LINQ_MODE: "practice" });
    expect(rampProvider()).toBeNull();
  });

  it("Sui testnet: practice, paying Bursr's testnet stand-in for Linq (never a Stellar address)", async () => {
    const standIn = "0x" + "5e".repeat(32);
    live("sui", { SUI_NETWORK: "testnet", LINQ_MODE: "practice", SUI_PRACTICE_LINQ_ADDRESS: standIn });
    const p = rampProvider();
    expect(p?.name).toBe("practice");
    expect(p?.chain).toBe("sui");
    await expect(p?.accountName("000", "0123456789")).resolves.toMatch(/practice/i);
    const bank = { bankCode: "000", bankName: "Practice Bank", accountNumber: "0123456789", accountName: "A" };
    const placed = await p!.startOffRamp({ orderId: "o", usdMicros: 0n, ngnKobo: 160_000n, bank, customerRef: "b", refundAddress: "0x" + "ab".repeat(32), chain: "sui", exactNgn: true });
    expect(placed).toMatchObject({ depositAddress: standIn, usdMicros: 1_000_000n, ngnKobo: 160_000n });
    expect(placed.providerOrderId).toMatch(/^practice-/);
    live("sui", { SUI_NETWORK: "testnet", LINQ_MODE: "live" });
    expect(rampProvider()).toBeNull(); // Linq is mainnet only
  });

  it("Sui practice is only for the live Sui edition on testnet: never mainnet, never another edition or the dry run", () => {
    live("sui", { SUI_NETWORK: "mainnet", LINQ_MODE: "practice" });
    expect(rampProvider()).toBeNull();
    vi.stubEnv("BURSAR_MODE", "dry-run");
    vi.stubEnv("BURSR_CHAIN", "sui");
    vi.stubEnv("SUI_NETWORK", "testnet");
    vi.stubEnv("STELLAR_NETWORK", "testnet");
    // The dry run keeps its own practice (lib/ramp-orders.ts, Stellar's): unchanged.
    expect(rampProvider()).toMatchObject({ name: "practice", chain: "stellar" });
    vi.stubEnv("BURSR_CHAIN", "near");
    expect(rampProvider()).toMatchObject({ name: "practice", chain: "stellar" });
  });

  it("Stellar is as before: practice on testnet, Linq on mainnet", () => {
    live("stellar", { STELLAR_NETWORK: "testnet", LINQ_MODE: "practice" });
    expect(rampProvider()).toMatchObject({ name: "practice", chain: "stellar" });
    live("stellar", { STELLAR_NETWORK: "mainnet", STELLAR_RPC_URL: "https://rpc.test", LINQ_MODE: "live" });
    expect(rampProvider()).toMatchObject({ name: "linq", chain: "stellar" });
    live("stellar", { STELLAR_NETWORK: "testnet", LINQ_MODE: "live" });
    expect(rampProvider()).toBeNull();
  });
});
