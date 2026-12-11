import { afterEach, describe, expect, it } from "vitest";
import snapshot from "../../../fixtures/tokens.snapshot.json";
import type { Token } from "./oneclick";
import { NAIRA_BANK } from "./naira-payee";
import { STELLAR_USDC } from "./stellar-vault";
import { starterRules } from "./starter-rules";
import { suiUsdcToken } from "./sui-network";
import { payoutTokens, stablecoinsFrom } from "./tokens";

// Each edition's first rules and payout tokens. No network: the NEAR list comes
// from the saved 1Click snapshot, and the Stellar and Sui lists are fixed.

const keep = { ...process.env };
afterEach(() => {
  process.env = { ...keep };
});
const set = (vars: Record<string, string>) => Object.assign(process.env, vars);
const nearTokens = () => stablecoinsFrom(snapshot as Token[]);

describe("starter rules per edition", () => {
  it("NEAR (live): USDC on NEAR as the treasury, three ways to pay", () => {
    set({ BURSAR_MODE: "live", BURSR_CHAIN: "near" });
    const r = starterRules(nearTokens());
    expect(r.treasury.chain).toBe("near");
    expect(r.payoutTokens.map((t) => `${t.symbol}@${t.chain}`)).toEqual(["USDC@near", "USDT@tron", "USDC@base"]);
  });

  it("practice with BURSR_CHAIN=sui keeps the NEAR rules", () => {
    set({ BURSAR_MODE: "dry-run", BURSR_CHAIN: "sui" });
    expect(starterRules(nearTokens()).treasury.chain).toBe("near");
  });

  it("Stellar: everything in USDC on Stellar", () => {
    set({ BURSAR_MODE: "live", BURSR_CHAIN: "stellar" });
    const r = starterRules(nearTokens());
    expect(r.treasury).toEqual(STELLAR_USDC);
    expect(r.payoutTokens).toEqual([STELLAR_USDC]);
  });

  it("Sui (live): everything in USDC on Sui, named by its coin type, no fee", () => {
    set({ BURSAR_MODE: "live", BURSR_CHAIN: "sui", SUI_NETWORK: "testnet" });
    const r = starterRules(nearTokens());
    expect(r.treasury).toEqual(suiUsdcToken());
    expect(r.treasury.assetId).toMatch(/::usdc::USDC$/);
    expect(r.payoutTokens).toEqual([suiUsdcToken()]);
    expect(r.fee).toBeNull();
  });
});

describe("payout tokens per edition", () => {
  it("Stellar: USDC on Stellar and naira to a bank", async () => {
    set({ BURSAR_MODE: "live", BURSR_CHAIN: "stellar" });
    expect(await payoutTokens()).toEqual([STELLAR_USDC, NAIRA_BANK]);
  });

  it("Sui (live, testnet): USDC on Sui, by its coin type, not 1Click's id, then practice naira to a bank", async () => {
    set({ BURSAR_MODE: "live", BURSR_CHAIN: "sui", SUI_NETWORK: "testnet" });
    const tokens = await payoutTokens();
    expect(tokens).toEqual([suiUsdcToken(), NAIRA_BANK]);
    expect(tokens[0].assetId.startsWith("nep141:")).toBe(false);
  });
});
