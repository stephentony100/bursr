import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Sui edition's payout tokens: USDC on Sui only on testnet; on mainnet also
// the stablecoins on other chains that 1Click pays out (the NEAR edition's set).
// The network is faked (suiNetwork() refuses mainnet today); fetch fails, so the
// token list comes from the saved 1Click snapshot. No network here.

const h = vi.hoisted(() => ({ network: "testnet" as "testnet" | "mainnet" }));
vi.mock("./sui-network", async (importOriginal) => {
  const real = await importOriginal<typeof import("./sui-network")>();
  return { ...real, isSuiEdition: () => true, suiNetwork: () => ({ ...real.suiNetwork(), network: h.network }) };
});

import { resetSuiNetworkCache, setMainnetDeployForTests, suiUsdcToken } from "./sui-network";
import { NAIRA_BANK } from "./naira-payee";
import { payoutTokens } from "./tokens";

// Mainnet tests (the switch on) stand in for a locked mainnet.json naming 0xabab…: settings may only repeat its ids.
beforeEach(() => setMainnetDeployForTests({ packageId: `0x${"ab".repeat(32)}`, originalPackageId: `0x${"ab".repeat(32)}` }));
afterEach(() => resetSuiNetworkCache());

const keep = { ...process.env };
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));
  Object.assign(process.env, { BURSAR_MODE: "live", BURSR_CHAIN: "sui", SUI_NETWORK: "testnet" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...keep };
});

describe("payout tokens in the Sui edition", () => {
  it("testnet: USDC on Sui only (other chains start with mainnet), plus naira to a bank in practice", async () => {
    h.network = "testnet";
    expect(await payoutTokens()).toEqual([suiUsdcToken(), NAIRA_BANK]);
    Object.assign(process.env, { LINQ_MODE: "live" }); // Linq is mainnet only: no naira on testnet then.
    expect(await payoutTokens()).toEqual([suiUsdcToken()]);
  });

  it("mainnet: USDC on Sui first, then the other chains' stablecoins from 1Click's list", async () => {
    h.network = "mainnet";
    Object.assign(process.env, { LINQ_MODE: "live" }); // no practice naira (testnet only), and Linq not set up here
    const tokens = await payoutTokens();
    expect(tokens[0]).toEqual(suiUsdcToken());
    const names = tokens.map((t) => `${t.symbol}@${t.chain}`);
    expect(names).toEqual(expect.arrayContaining(["USDT@tron", "USDC@base", "USDC@near"]));
    // Sui USDC appears once, named by its coin type (the vault's), never by 1Click's id.
    expect(tokens.filter((t) => t.chain === "sui")).toEqual([suiUsdcToken()]);
    // Every other chain's token is 1Click's id, which the quote's destinationAsset uses.
    expect(tokens.slice(1).every((t) => t.assetId.startsWith("nep141:") || t.assetId.startsWith("nep245:"))).toBe(true);
    expect(names).not.toContain("NGN@naira");
  });
});

describe("payout tokens with a real mainnet value (the mainnet switch)", () => {
  it("SUI_NETWORK=mainnet without the switch: refused, never a mainnet list", async () => {
    Object.assign(process.env, { SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "0", SUI_VAULT_PACKAGE_ID: "0x" + "ab".repeat(32) });
    h.network = "mainnet";
    await expect(payoutTokens()).rejects.toThrow("The Sui edition runs on testnet only for now.");
  });

  it("with the switch on: mainnet USDC on Sui first, then other chains", async () => {
    Object.assign(process.env, { SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "1", SUI_VAULT_PACKAGE_ID: "0x" + "ab".repeat(32) });
    h.network = "mainnet";
    const tokens = await payoutTokens();
    expect(tokens[0].assetId).toBe("0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC");
    expect(tokens.length).toBeGreaterThan(1);
    // Naira to a bank only once Linq is set up live here.
    expect(tokens.some((t) => t.assetId === NAIRA_BANK.assetId)).toBe(false);
    Object.assign(process.env, { LINQ_MODE: "live", LINQ_BASE_URL: "https://linq.example", LINQ_API_KEY: "k" });
    expect((await payoutTokens()).at(-1)).toEqual(NAIRA_BANK);
  });
});
