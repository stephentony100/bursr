import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { clearChat, markCardDone, saveChatTurn } from "../chat-log";
import { loadSampleBusiness } from "../demo-loader";
import { demoOwner, issueSessionCookie, sessionFromCookie, type OwnerSession } from "../owner";
import { createTestDb } from "../test-db";
import type { quotePayout } from "../quotes";
import { amountOutFor } from "../quotes";
import { chat, chatTools, confirmCard, ownerWords, ownerWroteAmount, runToolForTest } from "./chat";
import { NAIRA_BANK } from "../naira-payee";
import { runAgent } from "./engine";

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

  it("every card says when it expires (15 minutes); a two-choice card takes the earlier of its two", async () => {
    const before = Date.now();
    const r = await chat(t.db, owner, [{ role: "user", content: "Run payday now" }]);
    const at = Date.parse(r.cards[0].expiresAt);
    expect(at).toBeGreaterThanOrEqual(before + 15 * 60_000);
    expect(at).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
    const p = await t.db.payee.findFirstOrThrow({ where: { removedAt: null, recurring: { contains: "week" } } });
    const { cards } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: p.name, amount_usd: "5" }, `Pay ${p.name} $5`, new Date("2026-11-11T10:00:00Z"));
    expect(cards[0].alt).toBeDefined();
    const pairAt = Date.parse(cards[0].expiresAt);
    expect(pairAt).toBeGreaterThan(Date.now());
    expect(pairAt).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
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

  it("matches a shorter or longer version of a name, not an unrelated person who shares a first word", async () => {
    // The model sends a fuller name than the record (just "Bisi"): still matches.
    const bisi = await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Bisi Adeyemi", amount_usd: "5" }, "Pay Bisi Adeyemi $5");
    expect(bisi.cards[0].addPerson).toBeUndefined();
    expect(JSON.stringify(bisi.out)).not.toMatch(/isn't on your People list/);
    // A different full name that happens to share a first word with a real payee (Tunde Okafor): no match.
    const nobody = await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Tunde Nobody", amount_usd: "5" }, "Pay Tunde Nobody $5");
    expect(nobody.cards[0].addPerson).toBe("Tunde Nobody");
  });

  it("regular pay due within 3 days: the card asks extra or pay early, naming the regular amount; pay early skips that payday", async () => {
    const p = await t.db.payee.findFirstOrThrow({ where: { removedAt: null, recurring: { contains: "week" } } });
    await t.db.payee.update({ where: { id: p.id }, data: { trustedAt: new Date() } });
    const now = new Date("2026-11-11T10:00:00Z"); // Wednesday; the sample's weekly payday is Friday, 2 days away
    const { cards } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: p.name, amount_usd: "5" }, `Pay ${p.name} $5`, now);
    expect(cards[0].alt?.confirm).toBe("Pay early");
    expect(cards[0].detail).toMatch(/gets \$[\d,.]+ on Fri 13 Nov/);
    expect(cards[0].detail).toMatch(/Is this \$5\.00 extra on top, or their pay early\? Paying early means I pay \$5\.00 now and skip them that day\./);
    const r = await confirmCard(t.db, owner, cards[0].alt!.token, fakeQuote);
    const item = await t.db.planItem.findUniqueOrThrow({ where: { id: r.itemId! } });
    const friday = "2026-11-13";
    expect(item.dueKey).toBe(`${p.id}@${friday}`);
    expect(item.payPeriod).toBe("2026-11-09"); // the week (Monday to Sunday) it was for
    // The same pay date can't be paid early twice.
    await expect(confirmCard(t.db, owner, cards[0].alt!.token, fakeQuote)).rejects.toThrow(/already/i);
    // Payday itself skips them: no second wages item is created, or paid, for the same pay date.
    await runAgent(t.db, { now: new Date(`${friday}T10:00:00Z`), dueBy: "payday", quote: fakeQuote });
    expect(await t.db.planItem.findMany({ where: { dueKey: `${p.id}@${friday}` } })).toHaveLength(1);
  });

  it("pay early checks the week again when confirmed: a payday change in between that paid that week refuses it", async () => {
    const p = await t.db.payee.findFirstOrThrow({ where: { removedAt: null, recurring: { contains: "week" } } });
    await t.db.payee.update({ where: { id: p.id }, data: { trustedAt: new Date() } });
    const { cards } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: p.name, amount_usd: "5" }, `Pay ${p.name} $5`, new Date("2026-11-11T10:00:00Z"));
    expect(cards[0].alt?.confirm).toBe("Pay early"); // for Fri 13 Nov
    // Before the owner confirms, the weekly payday moves to Thursday and the agent pays Thu 12 Nov, in the same week.
    const business = await t.db.business.findFirstOrThrow();
    await t.db.business.update({ where: { id: business.id }, data: { rules: JSON.stringify({ ...JSON.parse(business.rules), paydayWeekday: 4 }) } });
    const plan = await t.db.plan.create({ data: { status: "approved", approvedAt: new Date(), approvedBy: "agent", capLeftUsd: "0" } });
    await t.db.planItem.create({
      data: { planId: plan.id, kind: "wages", payeeId: p.id, payeeName: p.name, forWhat: "Weekly pay", amountUsd: "1000000", payout: p.payout, placement: "in", payStatus: "delivered", dueKey: `${p.id}@2026-11-12`, dueOn: "2026-11-12", payPeriod: "2026-11-09" },
    });
    await expect(confirmCard(t.db, owner, cards[0].alt!.token, fakeQuote)).rejects.toThrow(`${p.name}'s pay for that week is already paid or on its way.`);
    expect(await t.db.planItem.count({ where: { dueKey: `${p.id}@2026-11-13` } })).toBe(0);
  });

  it("pay early is offered only for a payday the agent would pay: not one in a week already paid", async () => {
    const p = await t.db.payee.findFirstOrThrow({ where: { removedAt: null, recurring: { contains: "week" } } });
    // Paid Monday 16 Nov (the payday was Monday); the business is back on Friday, so Friday 20th's week is paid.
    const plan = await t.db.plan.create({ data: { status: "approved", approvedAt: new Date(), approvedBy: "agent", capLeftUsd: "0" } });
    await t.db.planItem.create({
      data: { planId: plan.id, kind: "wages", payeeId: p.id, payeeName: p.name, forWhat: "Weekly pay", amountUsd: "1000000", payout: p.payout, placement: "in", payStatus: "delivered", dueKey: `${p.id}@2026-11-16`, dueOn: "2026-11-16" },
    });
    const { cards } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: p.name, amount_usd: "5" }, `Pay ${p.name} $5`, new Date("2026-11-18T10:00:00Z"));
    expect(cards[0].alt).toBeUndefined(); // Fri 20 Nov won't be paid; Fri 27 Nov is more than 3 days away
    expect(cards[0].confirm).toBe("Yes, pay it");
  });

  it("a card works once: confirming an already-used token is refused", async () => {
    const r = await chat(t.db, owner, [{ role: "user", content: "Run payday now" }]);
    const token = r.cards[0].token;
    await saveChatTurn(t.db, "assistant", r.reply, r.cards);
    const done = await confirmCard(t.db, owner, token, fakeQuote);
    await markCardDone(t.db, token, done.message);
    await expect(confirmCard(t.db, owner, token, fakeQuote)).rejects.toThrow(/already used/i);
  });

  it("a card pays once, even if the agent's run fails after the payment was set up and the page is reloaded", async () => {
    const supplier = await t.db.payee.findFirstOrThrow({ where: { removedAt: null, recurring: "null" } });
    const { cards } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: supplier.name, amount_usd: "5" }, `Pay ${supplier.name} $5`);
    const token = cards[0].token;
    await saveChatTurn(t.db, "assistant", "Here you go.", cards);
    const failing = (async () => {
      throw new Error("network down");
    }) as unknown as typeof runAgent;
    const first = await confirmCard(t.db, owner, token, fakeQuote, { runAgent: failing });
    expect(first.message).toBe(`Asked the agent to pay ${supplier.name} $5.00. Watch the feed for how it goes.`);
    // The card wasn't marked done (the action failed before that); a second click is still refused.
    await expect(confirmCard(t.db, owner, token, fakeQuote)).rejects.toThrow("This card was already used.");
    // "New chat" doesn't make it usable again either.
    await clearChat(t.db);
    await expect(confirmCard(t.db, owner, token, fakeQuote)).rejects.toThrow("This card was already used.");
    expect(await t.db.planItem.count({ where: { payeeId: supplier.id, kind: "one_off" } })).toBe(1);
  });

  it("a two-choice card: once one choice is confirmed, the other is refused, even before either is marked done", async () => {
    const p = await t.db.payee.findFirstOrThrow({ where: { removedAt: null, recurring: { contains: "week" } } });
    await t.db.payee.update({ where: { id: p.id }, data: { trustedAt: new Date() } });
    const now = new Date("2026-11-11T10:00:00Z");
    const { cards } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: p.name, amount_usd: "5" }, `Pay ${p.name} $5`, now);
    await confirmCard(t.db, owner, cards[0].token, fakeQuote); // extra on top
    await expect(confirmCard(t.db, owner, cards[0].alt!.token, fakeQuote)).rejects.toThrow("This card was already used.");
    expect(await t.db.planItem.count({ where: { payeeId: p.id, plan: { approvedBy: { not: "agent" } } } })).toBe(1);
  });

  it("a two-choice card: once either choice is marked done, the other is refused too", async () => {
    const p = await t.db.payee.findFirstOrThrow({ where: { removedAt: null, recurring: { contains: "week" } } });
    await t.db.payee.update({ where: { id: p.id }, data: { trustedAt: new Date() } });
    const now = new Date("2026-11-11T10:00:00Z");
    const { cards } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: p.name, amount_usd: "5" }, `Pay ${p.name} $5`, now);
    const [extraToken, earlyToken] = [cards[0].token, cards[0].alt!.token];
    await saveChatTurn(t.db, "assistant", "Extra or early?", cards);
    const r = await confirmCard(t.db, owner, earlyToken, fakeQuote);
    // What confirmCardAction does: mark the confirmed token done, and its sibling too.
    await markCardDone(t.db, earlyToken, r.message);
    await markCardDone(t.db, extraToken, r.message);
    await expect(confirmCard(t.db, owner, earlyToken, fakeQuote)).rejects.toThrow(/already used/i);
    await expect(confirmCard(t.db, owner, extraToken, fakeQuote)).rejects.toThrow(/already used/i);
  });
});

describe("Sui edition: asking in naira for people paid in naira", () => {
  const suiUsdc = { assetId: "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC", symbol: "USDC", chain: "sui", decimals: 6 };
  let kemi = "";
  beforeEach(async () => {
    const b = (await t.db.business.findUniqueOrThrow({ where: { id: "main" } }));
    await t.db.business.update({ where: { id: "main" }, data: { rules: JSON.stringify({ ...JSON.parse(b.rules), treasury: suiUsdc, payoutTokens: [suiUsdc], fee: null }) } });
    kemi = (await t.db.payee.create({
      data: {
        name: "Kemi Ade",
        category: "staff",
        payout: JSON.stringify({ token: NAIRA_BANK, address: "058:0123456789", memo: "KEMI ADE" }),
        recurring: JSON.stringify({ amountUsd: "50000000", amountNgn: "8000000", every: "month", day: 28 }),
        trustedAt: new Date("2026-11-01"),
      },
    })).id;
  });
  const NOW = new Date("2026-11-11T10:00:00Z");

  it("'Pay Kemi ₦50,000' makes a card in naira, with the dollar cost at today's rate", async () => {
    for (const words of ["Pay Kemi ₦50,000", "pay kemi N50,000", "Pay Kemi 50,000 naira"]) {
      const { out, cards } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Kemi", amount_ngn: "50,000" }, words, NOW);
      expect(out).toMatchObject({ card: "shown to the owner", amount: "₦50,000 (about $31.25 at today's rate)" });
      expect(cards[0]).toMatchObject({ title: "Pay Kemi Ade ₦50,000", detail: "Extra pay. About $31.25 from your Bursr wallet at today's rate (₦1,600 per $1)." });
    }
  });

  it("confirming keeps the naira and the rate on the payment", async () => {
    const { cards } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Kemi", amount_ngn: "50,000" }, "Pay Kemi ₦50,000", NOW);
    const r = await confirmCard(t.db, owner, cards[0].token, fakeQuote, { runAgent: async () => ({ newPayments: 0, attempted: 0, sent: 0, waiting: 0, failed: 0, needsOwner: 0 }) as never });
    const item = await t.db.planItem.findUniqueOrThrow({ where: { id: r.itemId! } });
    expect(item.amountUsd).toBe("31250000");
    expect(JSON.parse(item.quote!)).toMatchObject({ ngnKobo: "5000000", rate: "160000" });
  });

  it("never invents naira, never reads naira as dollars, and naira only for people paid in naira", async () => {
    // Not in the owner's words.
    expect((await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Kemi", amount_ngn: "60,000" }, "Pay Kemi ₦50,000", NOW)).out).toMatchObject({ error: expect.stringMatching(/didn't write ₦60,000/) });
    // Written without a naira mark: not naira.
    expect((await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Kemi", amount_ngn: "50,000" }, "Pay Kemi 50,000", NOW)).out).toMatchObject({ error: expect.any(String) });
    // Badly formed.
    expect((await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Kemi", amount_ngn: "50,00" }, "Pay Kemi ₦50,00", NOW)).out).toMatchObject({ error: expect.any(String) });
    // A naira figure as dollars.
    const asDollars = await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Kemi", amount_usd: "50000" }, "Pay Kemi ₦50,000", NOW);
    expect(asDollars.out).toMatchObject({ error: expect.stringMatching(/naira/) });
    expect(asDollars.cards).toEqual([]);
    // Naira for someone paid in dollars.
    const usdPerson = (await t.db.payee.findFirstOrThrow({ where: { NOT: { id: kemi } } })).name;
    const wrong = await runToolForTest(t.db, owner, "propose_payment", { payee_name: usdPerson, amount_ngn: "50,000" }, `Pay ${usdPerson} ₦50,000`, NOW);
    expect(wrong.out).toMatchObject({ error: expect.stringMatching(/not naira/) });
    expect(wrong.cards).toEqual([]);
  });

  it("'50 thousand naira' or '50k naira' never becomes a $50 card; dollars marked as dollars still work next to naira", async () => {
    for (const words of ["Pay Kemi 50 thousand naira", "Pay Kemi 50k naira", "pay kemi 50 naira thousand"]) {
      const r = await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Kemi", amount_usd: "50" }, words, NOW);
      expect(r.out).toMatchObject({ error: expect.stringMatching(/naira/) });
      expect(r.cards).toEqual([]);
    }
    // "₦50k" is ₦50,000, never ₦50.
    const k = await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Kemi", amount_ngn: "50" }, "Pay Kemi ₦50k", NOW);
    expect(k.cards).toEqual([]);
    expect((await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Kemi", amount_ngn: "50k" }, "Pay Kemi ₦50k", NOW)).cards[0].title).toBe("Pay Kemi Ade ₦50,000");
    const both = await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Kemi", amount_usd: "20" }, "Pay Kemi $20, not 50k naira", NOW);
    expect(both.cards[0].title).toBe("Pay Kemi Ade $20.00");
  });

  it("'₦50 thousand', '₦50 k' or 'N50 million' is never read as ₦50, nor as $50", async () => {
    for (const words of ["Pay Kemi ₦50 thousand", "Pay Kemi ₦50 k", "Pay Kemi N50 million"]) {
      for (const args of [{ amount_ngn: "50" }, { amount_usd: "50" }]) {
        const r = await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Kemi", ...args }, words, NOW);
        expect(r.out).toMatchObject({ error: expect.any(String) });
        expect(r.cards).toEqual([]);
      }
    }
  });

  it("dollars still work for people paid in naira", async () => {
    const { cards } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: "Kemi", amount_usd: "20" }, "Pay Kemi $20", NOW);
    expect(cards[0].title).toBe("Pay Kemi Ade $20.00");
  });

  it("the model is offered amount_ngn only in the Sui edition", () => {
    const params = (sui: boolean) => JSON.stringify(chatTools(sui).find((x) => x.type === "function" && x.function.name === "propose_payment"));
    expect(params(true)).toMatch(/amount_ngn/);
    expect(params(false)).not.toMatch(/amount_ngn/);
  });
});

describe("other editions: naira is still refused, as before", () => {
  it("a naira figure is never read as dollars", async () => {
    const p = (await t.db.payee.findFirstOrThrow({ where: { recurring: { not: "null" } } })).name;
    const { out, cards } = await runToolForTest(t.db, owner, "propose_payment", { payee_name: p, amount_usd: "50000", amount_ngn: "50,000" }, `Pay ${p} ₦50,000`);
    expect(out).toMatchObject({ error: expect.stringMatching(/Payments are set in US dollars/) });
    expect(cards).toEqual([]);
  });
});
