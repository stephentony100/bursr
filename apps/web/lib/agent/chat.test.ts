import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { loadSampleBusiness } from "../demo-loader";
import { demoOwner, issueSessionCookie, sessionFromCookie, type OwnerSession } from "../owner";
import { createTestDb } from "../test-db";
import type { quotePayout } from "../quotes";
import { amountOutFor } from "../quotes";
import { chat, confirmCard, ownerWords, ownerWroteAmount, runToolForTest } from "./chat";

const fakeQuote: typeof quotePayout = async (_t, payout, amountUsd) => {
  const out = amountOutFor(amountUsd, payout.token);
  return { ok: true, quote: { amountIn: out.toString(), minAmountIn: out.toString(), amountOut: out.toString(), withdrawFee: "0", timeEstimateSec: 10, at: new Date().toISOString() } };
};

// The chat without a NEAR AI key (built-in answers), the amount guard, and cards.
process.env.NEAR_AI_API_KEY = "";
process.env.BURSAR_AGENT = "off";
const t = createTestDb();
afterAll(() => t.close());
const owner = demoOwner();

beforeEach(async () => {
  await t.reset();
  await loadSampleBusiness(t.db);
}, 120_000);

describe("chat with the agent", () => {
  it("only accepts an amount the owner wrote", () => {
    expect(ownerWroteAmount("Pay Bisi a $20 bonus", "20")).toBe(true);
    expect(ownerWroteAmount("pay her 1,250.50 please", "1250.50")).toBe(true);
    expect(ownerWroteAmount("Pay Bisi a bonus", "20")).toBe(false);
    expect(ownerWroteAmount("Pay Bisi $200", "20")).toBe(false);
  });

  it("counts an amount the owner wrote a message or two earlier in the same conversation", () => {
    const history = [
      { role: "user" as const, content: "Pay Temiloluwa his pay today" },
      { role: "assistant" as const, content: "How much should I pay Temiloluwa?" },
      { role: "user" as const, content: "5 usdc" },
      { role: "assistant" as const, content: "I'll propose a payment of 5 USDC." },
      { role: "user" as const, content: "Alright, go ahead" },
    ];
    expect(ownerWroteAmount(ownerWords(history), "5")).toBe(true);
    // Only the owner's words count: an amount the assistant said is not the owner's.
    expect(ownerWroteAmount(ownerWords([{ role: "user", content: "pay him" }, { role: "assistant", content: "Shall I pay 50?" }, { role: "user", content: "yes" }]), "50")).toBe(false);
    // Older messages drop out.
    const old = [{ role: "user" as const, content: "pay 70" }, ...Array.from({ length: 4 }, () => ({ role: "user" as const, content: "ok" }))];
    expect(ownerWroteAmount(ownerWords(old), "70")).toBe(false);
  });

  it("without a NEAR AI key it answers the built-in questions from real data", async () => {
    const r = await chat(t.db, owner, [{ role: "user", content: "Which invoices are on hold, and why?" }]);
    expect(r.ai).toBe(false);
    expect(r.reply).toContain("Ek0 Fresh Foods");
    const other = await chat(t.db, owner, [{ role: "user", content: "hello" }]);
    expect(other.reply).toMatch(/needs a NEAR AI key/);
  });

  it("an action is a card; confirming it makes the agent act; a card can't be reused by someone else or forged", async () => {
    const r = await chat(t.db, owner, [{ role: "user", content: "Run payday now" }]);
    expect(r.cards).toHaveLength(1);
    const stranger = sessionFromCookie(issueSessionCookie("stranger.near", "ed25519:x")) as OwnerSession;
    await expect(confirmCard(t.db, stranger, r.cards[0].token, fakeQuote)).rejects.toThrow(/someone else/);
    await expect(confirmCard(t.db, owner, r.cards[0].token.replace(/.$/, "x"), fakeQuote)).rejects.toThrow(/expired/);
    const done = await confirmCard(t.db, owner, r.cards[0].token, fakeQuote);
    expect(done.message).toMatch(/paying \d+ payment/);
    expect(await t.db.planItem.count({ where: { payStatus: "sent" } })).toBeGreaterThan(0);
  });

  it("a card is never accepted as a sign-in cookie", async () => {
    const r = await chat(t.db, owner, [{ role: "user", content: "Run payday now" }]);
    expect(sessionFromCookie(r.cards[0].token)).toBeNull();
  });

  it("someone not on the People list: no payment card, an Add button instead", async () => {
    const { cards, out } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Tunde Nobody", amount_usd: "50" }, "Pay Tunde Nobody $50 for plumbing");
    expect(cards).toHaveLength(1);
    expect(cards[0].addPerson).toBe("Tunde Nobody");
    expect(JSON.stringify(out)).toMatch(/isn't on your People list/);
  });

  it("regular pay due within 3 days: the card asks extra or pay early; pay early skips that payday", async () => {
    const p = await t.db.payee.findFirstOrThrow({ where: { removedAt: null, recurring: { contains: "week" } } });
    await t.db.payee.update({ where: { id: p.id }, data: { trustedAt: new Date() } });
    const { cards } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: p.name, amount_usd: "5" }, `Pay ${p.name} $5`);
    expect(cards[0].alt?.confirm).toBe("Pay early");
    const r = await confirmCard(t.db, owner, cards[0].alt!.token, fakeQuote);
    const item = await t.db.planItem.findUniqueOrThrow({ where: { id: r.itemId! } });
    expect(item.dueKey).toMatch(new RegExp(`^${p.id}@\\d{4}-\\d{2}-\\d{2}$`));
    // The same pay date can't be paid early twice.
    await expect(confirmCard(t.db, owner, cards[0].alt!.token, fakeQuote)).rejects.toThrow(/already/i);
  });
});
