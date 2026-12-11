import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { demoTronAddress } from "./demo-addresses";
import { approveInvite, createInvite, declineInvite, listInvites, publicInvite, submitInvite } from "./invites";
import { markOnboarding, onboardingState } from "./onboarding";
import { demoOwner, issueSessionCookie, sessionFromCookie, type OwnerSession } from "./owner";
import { addPayee, setupBusiness } from "./owner-actions";
import { listPayees } from "./store";
import { createTestDb } from "./test-db";
import { NAIRA_BANK as NAIRA } from "./naira-payee";
import { rules, USDT_TRON } from "./test-fixtures";

const t = createTestDb();
afterAll(() => t.close());
const owner = demoOwner();
const stranger = sessionFromCookie(issueSessionCookie("stranger.near", "ed25519:x")) as OwnerSession;

beforeEach(() => t.reset());

describe("onboarding steps (practice mode)", () => {
  it("walks business → limits → people → agent → money → done, in order", async () => {
    const step = async () => (await onboardingState(t.db, owner)).current;
    expect(await step()).toBe("business");
    await setupBusiness(t.db, owner, { name: "Mama's Kitchen", rules: rules() });
    expect(await step()).toBe("limits");
    for (const [mark, next] of [
      ["limits", "people"],
      ["people", "agent"],
      ["agent", "money"],
      ["money", "done"],
    ] as const) {
      await markOnboarding(t.db, mark);
      expect(await step()).toBe(next);
    }
    await markOnboarding(t.db, "finished");
    expect((await onboardingState(t.db, owner)).finished).toBe(true);
  });

  it("without a signed-in owner the first step is the wallet", async () => {
    expect((await onboardingState(t.db, null)).current).toBe("wallet");
  });
});

describe("invites: the person fills in how they want to be paid; the owner approves", () => {
  beforeEach(() => setupBusiness(t.db, owner, { name: "Mama's Kitchen", rules: rules() }));

  it("only the owner can invite", async () => {
    await expect(createInvite(t.db, stranger, { name: "Ade", category: "staff", recurring: null })).rejects.toThrow();
  });

  it("they send their details once; nothing is payable until the owner approves", async () => {
    const inv = await createInvite(t.db, owner, { name: "Ade", category: "staff", recurring: { amountUsd: "50000000", every: "week" } });
    expect(await publicInvite(t.db, inv.token)).toMatchObject({ businessName: "Mama's Kitchen", name: "Ade", state: "open" });
    await expect(submitInvite(t.db, inv.token, { assetId: USDT_TRON.assetId, address: "not-an-address", memo: "" })).rejects.toThrow(/valid address/);
    await submitInvite(t.db, inv.token, { assetId: USDT_TRON.assetId, address: demoTronAddress("ade"), memo: "" });
    await expect(submitInvite(t.db, inv.token, { assetId: USDT_TRON.assetId, address: demoTronAddress("someone-else"), memo: "" })).rejects.toThrow(/already used|expired/);
    expect(await listPayees(t.db)).toHaveLength(0);
    expect((await publicInvite(t.db, inv.token))!.state).toBe("sent");

    await expect(approveInvite(t.db, stranger, inv.id)).rejects.toThrow();
    await approveInvite(t.db, owner, inv.id);
    const [ade] = await listPayees(t.db);
    expect(ade).toMatchObject({ name: "Ade", category: "staff", payout: { address: demoTronAddress("ade") }, trustedAt: null, recurring: { every: "week" } });
    expect(await listInvites(t.db)).toHaveLength(0);
  });

  it("an expired or declined link can't be used", async () => {
    const old = await createInvite(t.db, owner, { name: "Bola", category: "supplier", recurring: null }, new Date(Date.now() - 8 * 24 * 60 * 60_000));
    expect((await publicInvite(t.db, old.token))!.state).toBe("closed");
    await expect(submitInvite(t.db, old.token, { assetId: USDT_TRON.assetId, address: demoTronAddress("bola"), memo: "" })).rejects.toThrow(/expired/);
    const inv = await createInvite(t.db, owner, { name: "Chi", category: "staff", recurring: null });
    await declineInvite(t.db, owner, inv.id);
    await expect(submitInvite(t.db, inv.token, { assetId: USDT_TRON.assetId, address: demoTronAddress("chi"), memo: "" })).rejects.toThrow(/expired|used/);
  });
});

describe("memos in the Sui edition (the vault, and 1Click from it, can't send one)", () => {
  const owner = demoOwner();
  const suiRules = () => {
    const usdc = { assetId: "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC", symbol: "USDC" as const, chain: "sui", decimals: 6 };
    return rules({ treasury: usdc, payoutTokens: [usdc, USDT_TRON, NAIRA] });
  };

  it("the join page offers no memo, and a memo sent anyway is refused", async () => {
    await setupBusiness(t.db, owner, { name: "Stak", rules: suiRules() });
    const inv = await createInvite(t.db, owner, { name: "Tunde", category: "staff", recurring: null });
    expect(await publicInvite(t.db, inv.token)).toMatchObject({ state: "open", memo: false });
    await expect(submitInvite(t.db, inv.token, { assetId: USDT_TRON.assetId, address: demoTronAddress("tunde"), memo: "123456" })).rejects.toThrow(/memo/);
    await submitInvite(t.db, inv.token, { assetId: USDT_TRON.assetId, address: demoTronAddress("tunde"), memo: "" });
  });

  it("the owner can't save a memo for anyone either", async () => {
    await setupBusiness(t.db, owner, { name: "Stak", rules: suiRules() });
    await expect(
      addPayee(t.db, owner, { name: "Tunde", category: "staff", payout: { token: USDT_TRON, address: demoTronAddress("tunde"), memo: "123456" }, prices: [], recurring: null }),
    ).rejects.toThrow(/memo/);
  });

  describe("naira to a bank on the join page (Sui edition, with a naira provider)", () => {
    const suiRamp = () => ({ name: "practice" as const, chain: "sui" as const, quote: async () => ({}) as never, startOnRamp: async () => ({}) as never, startOffRamp: async () => ({}) as never, accountName: async () => "ADA OBI" });

    it("is offered with the banks when their pay is in naira (and then only naira) or there is no regular pay; never for dollar pay", async () => {
      await setupBusiness(t.db, owner, { name: "Stak", rules: suiRules() });
      const free = await createInvite(t.db, owner, { name: "Ada", category: "staff", recurring: null });
      const inNaira = await createInvite(t.db, owner, { name: "Bola", category: "staff", recurring: { amountUsd: "0", amountNgn: "8000000", every: "week" } });
      const inDollars = await createInvite(t.db, owner, { name: "Chi", category: "staff", recurring: { amountUsd: "50000000", every: "week" } });
      const a = (await publicInvite(t.db, free.token, new Date(), suiRamp))!;
      expect(a.naira).toMatchObject({ only: false });
      expect(a.naira!.banks.map((b) => b.code)).toContain("058");
      expect(a.tokens.length).toBeGreaterThan(0);
      const b = (await publicInvite(t.db, inNaira.token, new Date(), suiRamp))!;
      expect(b).toMatchObject({ naira: { only: true }, tokens: [] });
      expect((await publicInvite(t.db, inDollars.token, new Date(), suiRamp))!.naira).toBeNull();
      // No naira provider for Sui here: not offered.
      expect((await publicInvite(t.db, free.token, new Date(), () => null))!.naira).toBeNull();
    });

    it("isn't offered when the owner unticked naira in their spending rules, and a bank sent anyway is refused", async () => {
      await setupBusiness(t.db, owner, { name: "Stak", rules: rules({ ...suiRules(), payoutTokens: suiRules().payoutTokens.filter((x) => x.assetId !== NAIRA.assetId) }) });
      const free = await createInvite(t.db, owner, { name: "Ada", category: "staff", recurring: null });
      expect((await publicInvite(t.db, free.token, new Date(), suiRamp))!.naira).toBeNull();
      await expect(submitInvite(t.db, free.token, { assetId: "ngn:bank", address: "", memo: "", bankCode: "058", accountNumber: "0123456789" }, new Date(), suiRamp)).rejects.toThrow(/Pick how you want to be paid/);
    });

    it("takes their bank and account number, with the name the bank confirms; refuses a wallet when their pay is in naira", async () => {
      await setupBusiness(t.db, owner, { name: "Stak", rules: suiRules() });
      const inv = await createInvite(t.db, owner, { name: "Bola", category: "staff", recurring: { amountUsd: "0", amountNgn: "8000000", every: "week" } });
      await expect(submitInvite(t.db, inv.token, { assetId: USDT_TRON.assetId, address: demoTronAddress("bola"), memo: "" }, new Date(), suiRamp)).rejects.toThrow(/Pick your bank/);
      await expect(submitInvite(t.db, inv.token, { assetId: "ngn:bank", address: "", memo: "", bankCode: "058", accountNumber: "123" }, new Date(), suiRamp)).rejects.toThrow(/10 digits/);
      await expect(submitInvite(t.db, inv.token, { assetId: "ngn:bank", address: "", memo: "", bankCode: "999", accountNumber: "0123456789" }, new Date(), suiRamp)).rejects.toThrow(/Pick your bank/);
      await submitInvite(t.db, inv.token, { assetId: "ngn:bank", address: "", memo: "", bankCode: "058", accountNumber: "0123456789" }, new Date(), suiRamp);
      const [sent] = await listInvites(t.db);
      expect(sent.payout).toMatchObject({ token: { assetId: "ngn:bank" }, address: "058:0123456789", memo: "ADA OBI" });
    });

    it("pay set in naira is refused for an invite outside the Sui edition", async () => {
      await setupBusiness(t.db, owner, { name: "Mama's Kitchen", rules: rules() });
      await expect(createInvite(t.db, owner, { name: "Bola", category: "staff", recurring: { amountUsd: "0", amountNgn: "8000000", every: "week" } })).rejects.toThrow(/part of Bursr on Sui/);
    });
  });

  describe("naira to a bank on the join page, Stellar edition", () => {
    const stellarUsdc = { assetId: "stellar:USDC-GA5Z", symbol: "USDC" as const, chain: "stellar", decimals: 7 };
    const ngn = { assetId: "ngn:bank", symbol: "NGN" as const, chain: "ngn-bank", decimals: 2 };
    const stellarRules = () => rules({ treasury: stellarUsdc, payoutTokens: [stellarUsdc, ngn] });
    const stellarRamp = () => ({ name: "practice" as const, chain: "stellar" as const, quote: async () => ({}) as never, startOnRamp: async () => ({}) as never, startOffRamp: async () => ({}) as never, accountName: async () => "ADE BELLO" });

    it("with a Stellar naira provider: the bank fields, the bank-checked name, dollar pay kept", async () => {
      await setupBusiness(t.db, owner, { name: "Mama's Kitchen", rules: stellarRules() });
      const inv = await createInvite(t.db, owner, { name: "Ade", category: "staff", recurring: { amountUsd: "50000000", every: "week" } });
      const view = (await publicInvite(t.db, inv.token, new Date(), stellarRamp))!;
      expect(view.naira).toMatchObject({ only: false });
      // The naira token isn't offered as a "wallet": it is the bank choice.
      expect(view.tokens.map((t) => t.assetId)).toEqual([stellarUsdc.assetId]);
      await submitInvite(t.db, inv.token, { assetId: "ngn:bank", address: "", memo: "", bankCode: "058", accountNumber: "0123456789" }, new Date(), stellarRamp);
      const [sent] = await listInvites(t.db);
      expect(sent.payout).toMatchObject({ token: { assetId: "ngn:bank" }, address: "058:0123456789", memo: "ADE BELLO" });
    });

    it("without one, choosing naira works as before (its bank and account typed in)", async () => {
      await setupBusiness(t.db, owner, { name: "Mama's Kitchen", rules: stellarRules() });
      const inv = await createInvite(t.db, owner, { name: "Ade", category: "staff", recurring: null });
      const view = (await publicInvite(t.db, inv.token, new Date(), () => null))!;
      expect(view.naira).toBeNull();
      expect(view.tokens.map((t) => t.assetId)).toContain("ngn:bank");
      await submitInvite(t.db, inv.token, { assetId: "ngn:bank", address: "058:0123456789", memo: "" }, new Date(), () => null);
      expect((await listInvites(t.db))[0].payout).toMatchObject({ token: { assetId: "ngn:bank" }, address: "058:0123456789" });
    });
  });

  it("elsewhere the memo stays", async () => {
    await setupBusiness(t.db, owner, { name: "Mama's Kitchen", rules: rules() });
    const inv = await createInvite(t.db, owner, { name: "Ade", category: "staff", recurring: null });
    expect(await publicInvite(t.db, inv.token)).toMatchObject({ memo: true });
  });
});
