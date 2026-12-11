import { describe, expect, it } from "vitest";
import { NAIRA_BANK } from "./naira-payee";
import { payoutChoices } from "./payout-choices";
import { suiUsdcToken } from "./sui-network";
import { USDT_TRON } from "./test-fixtures";

// The "Where they get paid" form: naira to a bank is offered in the Stellar and Sui editions when a naira provider
// is set up here; in the Sui edition a new person's pay in naira is entered beside their bank.

const USDC = suiUsdcToken();
const practice = () => ({ name: "practice" as const, chain: "sui" as const });
const stellarPractice = () => ({ name: "practice" as const, chain: "stellar" as const });
const linq = () => ({ name: "linq" as const, chain: "sui" as const });

describe("payout choices on the person forms", () => {
  it("the Sui edition offers naira to a bank, with a naira pay box for a new person and no memo", () => {
    const c = payoutChoices([USDC, NAIRA_BANK], undefined, { stellar: false, sui: true, provider: practice });
    expect(c.options.map((o) => o.label)).toEqual(["USDC on Sui", "Naira to a bank"]);
    expect(c.options.at(-1)).toMatchObject({ value: NAIRA_BANK.assetId, naira: true });
    expect(c).toMatchObject({ memo: false, nairaPay: true });
    // Practice adds its practice bank; Linq doesn't.
    expect(c.banks[0].name).toMatch(/Practice/);
    expect(payoutChoices([USDC, NAIRA_BANK], undefined, { stellar: false, sui: true, provider: linq }).banks.some((b) => /Practice/.test(b.name))).toBe(false);
  });

  it("Sui: naira unticked in the spending rules isn't offered, even with a provider (someone already paid in naira keeps it)", () => {
    expect(payoutChoices([USDC], undefined, { stellar: false, sui: true, provider: linq })).toMatchObject({ nairaPay: false, options: [{ naira: false }] });
    const payee = { payout: { token: NAIRA_BANK, address: "058:0123456789", memo: "ADA OBI" } };
    expect(payoutChoices([USDC], payee, { stellar: false, sui: true, provider: linq }).options.map((o) => o.naira)).toEqual([false, true]);
  });

  it("editing someone keeps their details, and the naira pay box stays on the edit page's own fields", () => {
    const payee = { payout: { token: NAIRA_BANK, address: "058:0123456789", memo: "ADA OBI" } };
    const c = payoutChoices([USDC], payee, { stellar: false, sui: true, provider: practice });
    expect(c.current).toMatchObject({ token: NAIRA_BANK.assetId, bankCode: "058", accountNumber: "0123456789" });
    expect(c.nairaPay).toBe(false);
  });

  it("without a naira provider (or in practice mode, which is neither edition) naira isn't offered", () => {
    expect(payoutChoices([USDC], undefined, { stellar: false, sui: true, provider: () => null }).options.map((o) => o.naira)).toEqual([false]);
    expect(payoutChoices([USDT_TRON], undefined, { stellar: false, sui: false, provider: practice })).toMatchObject({ memo: true, nairaPay: false, options: [{ naira: false }] });
  });

  it("the Stellar edition is unchanged: naira offered, memo kept, no naira pay box", () => {
    const c = payoutChoices([USDT_TRON], undefined, { stellar: true, sui: false, provider: stellarPractice });
    expect(c.options.map((o) => o.naira)).toEqual([false, true]);
    expect(c).toMatchObject({ memo: true, nairaPay: false });
  });

  it("only a provider for the edition's own chain counts", () => {
    expect(payoutChoices([USDC], undefined, { stellar: false, sui: true, provider: stellarPractice }).options.map((o) => o.naira)).toEqual([false]);
    expect(payoutChoices([USDT_TRON], undefined, { stellar: true, sui: false, provider: practice }).options.map((o) => o.naira)).toEqual([false]);
  });
});
