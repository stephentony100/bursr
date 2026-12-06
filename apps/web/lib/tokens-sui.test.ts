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

import { suiUsdcToken } from "./sui-network";
import { payoutTokens } from "./tokens";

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
  it("testnet: USDC on Sui only (other chains start with mainnet)", async () => {
    h.network = "testnet";
    expect(await payoutTokens()).toEqual([suiUsdcToken()]);
  });

  it("mainnet: USDC on Sui first, then the other chains' stablecoins from 1Click's list", async () => {
    h.network = "mainnet";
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
