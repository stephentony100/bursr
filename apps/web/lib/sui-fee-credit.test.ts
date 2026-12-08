import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { claimSuiSetupFee, creditSuiFee, refundSuiFee, returnSuiFeeCredit, settleSuiFeeCredit, suiFeeCredit, takeSuiFeeCredit } from "./sui-naira";
import { scoped } from "./tenant";
import { createTestDb } from "./test-db";

// Bursr's fee credit on Sui: a fee Bursr was paid on a payment that came back refunded is owed back, and comes off the
// next Bursr fee (cash-out, naira payout, or the owner's naira pay). Integer micro-dollars, per business.

const t = createTestDb();
beforeEach(() => t.reset());
afterAll(() => t.close());

describe("Bursr's fee credit (Sui)", () => {
  it("is recorded once per refunded payment", async () => {
    expect(await creditSuiFee(t.db, "main", "ramp:o1", 650_000n)).toBe(true);
    expect(await creditSuiFee(t.db, "main", "ramp:o1", 650_000n)).toBe(false);
    expect(await creditSuiFee(t.db, "main", "item1", 0n)).toBe(false);
    expect(await suiFeeCredit(t.db, "main")).toBe(650_000n);
  });

  it("is used down to 0, and what's left carries forward", async () => {
    await creditSuiFee(t.db, "main", "ramp:o1", 650_000n);
    // Exactly what an approval was built with; or up to a fee (the agent).
    expect(await takeSuiFeeCredit(t.db, "main", "ramp:o2", 160_000n, { exact: true })).toBe(160_000n);
    expect(await suiFeeCredit(t.db, "main")).toBe(490_000n);
    expect(await takeSuiFeeCredit(t.db, "main", "item2", 900_000n)).toBe(490_000n);
    expect(await suiFeeCredit(t.db, "main")).toBe(0n);
    expect(await takeSuiFeeCredit(t.db, "main", "item3", 150_000n)).toBe(0n);
    expect(await takeSuiFeeCredit(t.db, "main", "ramp:o4", 150_000n, { exact: true })).toBeNull();
  });

  it("taken again for the same payment returns the same hold, never a second one", async () => {
    await creditSuiFee(t.db, "main", "ramp:o1", 650_000n);
    expect(await takeSuiFeeCredit(t.db, "main", "ramp:o2", 160_000n, { exact: true })).toBe(160_000n);
    expect(await takeSuiFeeCredit(t.db, "main", "ramp:o2", 160_000n, { exact: true })).toBe(160_000n);
    expect(await suiFeeCredit(t.db, "main")).toBe(490_000n);
  });

  it("comes back when the payment certainly wasn't paid; stays used once it was", async () => {
    await creditSuiFee(t.db, "main", "ramp:o1", 650_000n);
    await takeSuiFeeCredit(t.db, "main", "ramp:o2", 650_000n, { exact: true });
    await returnSuiFeeCredit(t.db, "main", "ramp:o2");
    await returnSuiFeeCredit(t.db, "main", "ramp:o2");
    expect(await suiFeeCredit(t.db, "main")).toBe(650_000n);
    await takeSuiFeeCredit(t.db, "main", "ramp:o3", 650_000n, { exact: true });
    await settleSuiFeeCredit(t.db, "main", "ramp:o3");
    await returnSuiFeeCredit(t.db, "main", "ramp:o3");
    expect(await suiFeeCredit(t.db, "main")).toBe(0n);
  });

  it("is never used twice in a race", async () => {
    await creditSuiFee(t.db, "main", "ramp:o1", 160_000n);
    const got = await Promise.all(["a", "b", "c", "d"].map((id) => takeSuiFeeCredit(t.db, "main", id, 160_000n, { exact: true })));
    expect(got.filter((g) => g === 160_000n)).toHaveLength(1);
    expect(await suiFeeCredit(t.db, "main")).toBe(0n);
    // Refunds recorded at once all count, each once.
    await Promise.all(["r1", "r2", "r1", "r3"].map((id) => creditSuiFee(t.db, "main", id, 100_000n)));
    expect(await suiFeeCredit(t.db, "main")).toBe(300_000n);
  });

  it("belongs to one business: the webhook (unscoped) and the business's own client see the same credit", async () => {
    await t.db.business.create({ data: { id: "b_one", name: "One", ownerAccountId: "sui:0x1", rules: "{}" } });
    await creditSuiFee(t.db, "b_one", "ramp:o1", 650_000n);
    expect(await suiFeeCredit(scoped(t.db, "b_one"), "b_one")).toBe(650_000n);
    expect(await suiFeeCredit(t.db, "main")).toBe(0n);
    expect(await takeSuiFeeCredit(scoped(t.db, "b_one"), "b_one", "x", 100_000n)).toBe(100_000n);
    expect(await suiFeeCredit(t.db, "b_one")).toBe(550_000n);
  });
});

describe("a refunded payment's fees (owner decision: the setup fee is charged once, on the first payment that goes through)", () => {
  const setup = () => t.db.setting.findUnique({ where: { key: "sui_naira_setup_fee" } });

  it("credits only the percentage part, and releases the setup fee claim instead", async () => {
    expect(await claimSuiSetupFee(t.db, "ramp:o1")).toBe(true);
    expect(await refundSuiFee(t.db, "main", "ramp:o1", 150_000n)).toBe(true);
    expect(await suiFeeCredit(t.db, "main")).toBe(150_000n);
    expect(await setup()).toBeNull();
    // The next payment that goes through carries the setup fee, once.
    expect(await claimSuiSetupFee(t.db, "item2")).toBe(true);
    expect(await claimSuiSetupFee(t.db, "item3")).toBe(false);
  });

  it("is handled once: a second refund neither credits again nor releases the next payment's claim", async () => {
    await claimSuiSetupFee(t.db, "ramp:o1");
    await refundSuiFee(t.db, "main", "ramp:o1", 150_000n);
    await claimSuiSetupFee(t.db, "item2");
    expect(await refundSuiFee(t.db, "main", "ramp:o1", 150_000n)).toBe(false);
    expect(await suiFeeCredit(t.db, "main")).toBe(150_000n);
    expect((await setup())?.value).toBe("item2");
  });

  it("in a race, exactly one refund handler credits and releases", async () => {
    await claimSuiSetupFee(t.db, "ramp:o1");
    const won = await Promise.all([1, 2, 3, 4].map(() => refundSuiFee(t.db, "main", "ramp:o1", 150_000n)));
    expect(won.filter(Boolean)).toHaveLength(1);
    expect(await suiFeeCredit(t.db, "main")).toBe(150_000n);
    expect(await setup()).toBeNull();
  });

  it("only its own claim is released (another business's, or another payment's, stays)", async () => {
    await claimSuiSetupFee(t.db, "item9");
    await t.db.business.create({ data: { id: "b_two", name: "Two", ownerAccountId: "sui:0x2", rules: "{}" } });
    await claimSuiSetupFee(scoped(t.db, "b_two"), "ramp:o1");
    await refundSuiFee(t.db, "b_two", "ramp:o1", 0n);
    expect((await setup())?.value).toBe("item9");
    expect(await t.db.setting.findUnique({ where: { key: "b_two:sui_naira_setup_fee" } })).toBeNull();
  });
});
