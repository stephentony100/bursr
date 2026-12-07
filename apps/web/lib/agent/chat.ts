import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import { z } from "zod";
import { agentAccount } from "../agent-account";
import type { PrismaClient } from "../generated/prisma/client";
import { readEnv } from "../env";
import { listInvoices } from "../invoices";
import { formatUsd, parseUnits, rescale, USD_DECIMALS } from "../money";
import { CARD_TTL_MS } from "../chat-cards";
import { claimCard, isCardDone } from "../chat-log";
import { openPayload, sealPayload, type OwnerSession } from "../owner";
import { requestOneOffPayment, setFrozen } from "../owner-actions";
import { dueKeyTaken, handledDueKeys } from "../plans";
import type { quotePayout } from "../quotes";
import { addDays, localDay, mayPayOn, nextDueOn, paidDatesByPayee, payWords, scheduleWords } from "../schedule";
import { getBusiness, listPayees } from "../store";
import { chainName } from "../tokens";
import { isNairaPayout } from "../naira-payee";
import { formatNaira, mentionsNaira, nairaAmountsIn, nairaToUsdMicros, ownerMarkedDollars, parseNairaAmount, paysInNaira, rateWords, suiNairaRate, withoutNairaAmounts } from "../naira-pay";
import { runAgent } from "./engine";
import { comingUp, needsYou, nextPayday } from "./view";

// Talking to Bursr's agent. The model (on NEAR AI Cloud, inside a TEE) can
// read the business's data through tools and can PROPOSE actions; every
// action becomes a card the owner confirms. It cannot add payees or change
// rules, and an amount is only accepted if the owner wrote it in their own
// message ("never invent amounts").

export const DEFAULT_CHAT_MODEL = "Qwen/Qwen3.6-35B-A3B-FP8";

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export type CardAction =
  | {
      kind: "pay";
      payeeId: string;
      payeeName: string;
      amountUsd: string;
      note: string;
      early?: { dueKey: string; dueOn: string; forWhat: string };
      /** Sui edition, someone paid in naira: the owner asked in naira (kobo), priced at koboPerUsd as amountUsd. */
      naira?: { ngnKobo: string; koboPerUsd: string };
    }
  | { kind: "add_person"; name: string }
  | { kind: "run_payday" }
  | { kind: "pause"; pause: boolean };

export interface ActionCard {
  token: string;
  title: string;
  detail: string;
  confirm: string;
  /** A second choice on the same card (e.g. "Pay early" next to "Extra on top"). Confirming either closes the card. */
  alt?: { token: string; confirm: string };
  /** "add_person": the button opens the add-person form over the chat instead of confirming on the server. */
  addPerson?: string;
  /** When the card stops working (ISO): its token's expiry, the earlier of the two for a two-choice card. Cards saved before this field existed lack it (lib/chat-cards.ts). */
  expiresAt: string;
}

export interface ChatReply {
  reply: string;
  cards: ActionCard[];
  /** The answer came from the model on NEAR AI Cloud (false: built-in answers, no key). */
  ai: boolean;
}

const DAY = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

/** `pair`: the two choices of one card share it, so confirming either uses up both (claimCard). */
function card(action: CardAction, owner: OwnerSession, pair?: string): ActionCard {
  const now = Date.now();
  const token = sealPayload({ action, owner: owner.accountId, ...(pair ? { pair } : {}) }, CARD_TTL_MS, now);
  const expiresAt = new Date(now + CARD_TTL_MS).toISOString();
  if (action.kind === "pay") {
    if (action.naira) {
      const cost = `About ${formatUsd(BigInt(action.amountUsd))} from your Bursr wallet at today's rate (${rateWords(BigInt(action.naira.koboPerUsd))}).`;
      return { token, expiresAt, title: `Pay ${action.payeeName} ${formatNaira(BigInt(action.naira.ngnKobo))}`, detail: `${action.note || "One-off payment"}. ${cost}`, confirm: "Yes, pay it" };
    }
    return { token, expiresAt, title: `Pay ${action.payeeName} ${formatUsd(BigInt(action.amountUsd))}`, detail: action.note || "One-off payment", confirm: "Yes, pay it" };
  }
  if (action.kind === "add_person") {
    return { token, expiresAt, title: `${action.name} isn't on your People list`, detail: "Add them first: type their details, or send them a link to fill in. Then ask me again.", confirm: `Add ${action.name}`, addPerson: action.name };
  }
  if (action.kind === "run_payday") return { token, expiresAt, title: "Run payday now", detail: "Pay everything due by the coming payday (routine payments go out at once).", confirm: "Run it" };
  return { token, expiresAt, title: action.pause ? "Pause all payments" : "Turn payments back on", detail: action.pause ? "Nothing goes out until you turn payments back on." : "The agent picks up anything that was waiting.", confirm: action.pause ? "Pause" : "Turn on" };
}

/**
 * The owner's own words in the last three messages they sent. An amount counts
 * when the owner typed it in one of these ("Pay Temi" … "5 usdc" … "go ahead"),
 * never when only the agent said it.
 */
export function ownerWords(history: ChatTurn[]): string {
  return history
    .filter((h) => h.role === "user")
    .slice(-3)
    .map((h) => h.content)
    .join("\n");
}

/** True when the owner's message contains this amount ("$20", "20", "1,250.50"), not just a number that starts the same. */
export function ownerWroteAmount(message: string, amount: string): boolean {
  const said = message.replace(/(\d),(\d)/g, "$1$2");
  const n = Number(amount);
  return (said.match(/\d+(?:\.\d+)?/g) ?? []).some((x) => Number(x) === n);
}

// --- tools -------------------------------------------------------------------

const BASE_TOOLS: ChatCompletionTool[] = [
  { type: "function", function: { name: "get_overview", description: "Money in the Bursr wallet, what is left of the weekly limit, the limits, autopilot, paused or not, the next payday and what it needs.", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "list_people", description: "Everyone the business pays: name, type, how and on which network they are paid, and their regular pay schedule.", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "recent_payments", description: "The most recent payments the agent made or tried, with status and reason.", parameters: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 30 } } } } },
  { type: "function", function: { name: "coming_up", description: "Payments the agent will make over the next two weeks, with their dates.", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "list_invoices", description: "Supplier invoices Bursr has read, with their check results and reasons.", parameters: { type: "object", properties: { only_problems: { type: "boolean" } } } } },
  { type: "function", function: { name: "needs_you", description: "Things waiting for the owner: payments to OK, payments that failed, money needed.", parameters: { type: "object", properties: {} } } },
  {
    type: "function",
    function: {
      name: "propose_payment",
      description:
        "Propose a payment to someone ALREADY on the owner's People list, in US dollars, including people paid in naira to a bank (they receive naira at the day's rate). Only when the owner asked for it and wrote the amount in dollars themselves; if they gave an amount in naira, ask for it in dollars. If they aren't on the list, this shows the owner a button to add them; never offer to pay someone who isn't on the list. Creates a confirmation card; nothing is paid until the owner confirms.",
      parameters: {
        type: "object",
        properties: { payee_name: { type: "string" }, amount_usd: { type: "string", description: "Exactly as the owner wrote it, e.g. 20 or 20.50" }, note: { type: "string" } },
        required: ["payee_name", "amount_usd"],
      },
    },
  },
  { type: "function", function: { name: "propose_run_payday", description: "Propose running payday now (pay everything due by the coming payday). Creates a confirmation card.", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "propose_pause", description: "Propose pausing all payments (pause=true) or turning them back on (pause=false). Creates a confirmation card.", parameters: { type: "object", properties: { pause: { type: "boolean" } }, required: ["pause"] } } },
];

/** Sui edition: people paid in naira have their pay set in naira, so the owner may ask in naira for them. */
const SUI_PROPOSE_PAYMENT: ChatCompletionTool = {
  type: "function",
  function: {
    name: "propose_payment",
    description:
      "Propose a payment to someone ALREADY on the owner's People list. Use amount_usd when the owner wrote dollars. For someone paid in naira to a bank the owner may write naira (₦50,000, N50,000, 50,000 naira): then use amount_ngn, exactly as written, and never amount_usd. Naira is only for people paid in naira. Only when the owner asked for it and wrote the amount themselves. If they aren't on the list, this shows the owner a button to add them; never offer to pay someone who isn't on the list. Creates a confirmation card; nothing is paid until the owner confirms.",
    parameters: {
      type: "object",
      properties: {
        payee_name: { type: "string" },
        amount_usd: { type: "string", description: "Dollars, exactly as the owner wrote them, e.g. 20 or 20.50" },
        amount_ngn: { type: "string", description: "Naira, exactly as the owner wrote them, e.g. 50,000 (people paid in naira only)" },
        note: { type: "string" },
      },
      required: ["payee_name"],
    },
  },
};

/** The tools for this edition: the Sui edition takes naira for people paid in naira. */
export function chatTools(sui: boolean): ChatCompletionTool[] {
  return sui ? BASE_TOOLS.map((tool) => (tool.type === "function" && tool.function.name === "propose_payment" ? SUI_PROPOSE_PAYMENT : tool)) : BASE_TOOLS;
}

interface ToolContext {
  db: PrismaClient;
  owner: OwnerSession;
  lastUserMessage: string;
  /** The owner's recent messages (ownerWords): where an amount must come from. */
  ownerWords: string;
  cards: ActionCard[];
  live: boolean;
  now?: Date;
}

async function runTool(name: string, rawArgs: string, ctx: ToolContext): Promise<unknown> {
  const { db } = ctx;
  const args = (() => {
    try {
      return JSON.parse(rawArgs || "{}") as Record<string, unknown>;
    } catch {
      return {};
    }
  })();
  const business = (await getBusiness(db))!;
  const rules = business.rules;
  switch (name) {
    case "get_overview": {
      const status = await (await agentAccount(db)).status().catch(() => null);
      const t = rules.treasury;
      const held = status ? rescale(status.balances[t.assetId] ?? 0n, t.decimals, USD_DECIMALS) : null;
      const payday = nextPayday(new Date(), rules.timeZone, rules.paydayWeekday);
      const due = (await comingUp(db)).filter((u) => u.dueOn <= payday).reduce((a, u) => a + u.amountUsd, 0n);
      const spent = status?.spentThisWeekUsd ?? 0n;
      return {
        business: business.name,
        bursar_wallet: held === null ? "unknown" : formatUsd(held),
        weekly_limit: formatUsd(BigInt(rules.weeklyCapUsd)),
        left_this_week: formatUsd(BigInt(rules.weeklyCapUsd) > spent ? BigInt(rules.weeklyCapUsd) - spent : 0n),
        largest_single_payment: formatUsd(BigInt(rules.perPaymentCapUsd)),
        ask_owner_above: formatUsd(BigInt(rules.approvalThresholdUsd)),
        autopilot: rules.autopilot,
        paused: rules.frozen,
        next_payday: DAY(payday),
        due_by_next_payday: formatUsd(due),
        mode: ctx.live ? "live (real money)" : "practice (practice money)",
      };
    }
    case "list_people":
      return (await listPayees(db)).map((p) => ({
        name: p.name,
        type: p.category,
        paid_in: !isNairaPayout(p.payout)
          ? `${p.payout.token.symbol} on ${chainName(p.payout.token.chain)}`
          : paysInNaira(rules, p)
            ? "naira to their Nigerian bank. Their pay is set in naira; each payday it costs dollars at that day's rate. The owner may ask to pay them in naira"
            : "naira to their Nigerian bank. Amounts are still set in US dollars; the owner pays them on Payments and they get naira at the day's rate",
        regular_pay: p.recurring
          ? `${paysInNaira(rules, p) ? formatNaira(BigInt(p.recurring.amountNgn!)) : formatUsd(BigInt(p.recurring.amountUsd))} ${scheduleWords(p.recurring, rules)}`
          : null,
        first_payment_needs_owner: !p.trustedAt,
      }));
    case "recent_payments": {
      const limit = Math.min(30, Math.max(1, Number(args.limit) || 10));
      const rows = await db.planItem.findMany({ where: { placement: "in", plan: { status: { not: "draft" } } }, orderBy: { id: "desc" }, take: limit });
      return rows.map((r) => ({ to: r.payeeName, for: r.forWhat, amount: formatUsd(BigInt(r.amountUsd)), status: r.payStatus, reason: r.payReason, sent: r.sentAt?.toISOString().slice(0, 16) ?? null }));
    }
    case "coming_up":
      return (await comingUp(db)).map((u) => ({ on: DAY(u.dueOn), to: u.payeeName, for: u.forWhat, amount: formatUsd(u.amountUsd) }));
    case "list_invoices": {
      const all = await listInvoices(db);
      const pick = args.only_problems ? all.filter((i) => !["ready", "flag"].includes(i.status)) : all;
      return pick.slice(0, 20).map((i) => ({
        supplier: i.supplierName,
        number: i.invoiceNumber,
        amount: formatUsd(i.totalUsd),
        status: i.status,
        reasons: i.results.filter((r) => r.status !== "pass").map((r) => r.reason),
      }));
    }
    case "needs_you":
      // A payment handed to the owner says why in plain words, not a code.
      return (await needsYou(db)).map((n) => ({ what: n.kind === "owner" ? n.reason : n.kind, to: n.payeeName, for: n.forWhat, amount: formatUsd(n.amountUsd), why: n.reason }));
    case "propose_payment": {
      // Sui edition: naira for people paid in naira ("₦50,000"), stored in kobo, never read as dollars or as a float.
      const sui = rules.treasury.chain === "sui";
      const ngnArg = sui && args.amount_ngn !== undefined && String(args.amount_ngn).trim() !== "" ? String(args.amount_ngn) : null;
      let ngnKobo: bigint | null = null;
      let amountText = "";
      if (ngnArg !== null) {
        ngnKobo = parseNairaAmount(ngnArg);
        if (ngnKobo === null) return { error: "Ask the owner for the exact amount in naira, like ₦50,000." };
        // Never invent amounts: this naira figure must be in the owner's own words, marked as naira.
        if (!nairaAmountsIn(ctx.ownerWords).includes(ngnKobo)) {
          return { error: `The owner didn't write ${formatNaira(ngnKobo)} in their recent messages. Ask them to type the amount; do not guess.` };
        }
      } else {
        amountText = String(args.amount_usd ?? "").replace(/[$,\s]/g, "");
        if (!/^\d+(\.\d{1,2})?$/.test(amountText)) return { error: "Ask the owner for the exact amount." };
        if (sui) {
          // A naira figure must never become dollars: the dollars must be in the owner's words apart from any naira.
          // When the last message talks about naira ("50 thousand naira", "50k naira"), the figure counts as dollars only
          // if the owner marked it as dollars ("$50", "50 dollars"); otherwise it is refused, as before.
          const lastTalksNaira = mentionsNaira(ctx.ownerWords.split("\n").at(-1) ?? "");
          const words = withoutNairaAmounts(ctx.ownerWords);
          if (!(lastTalksNaira ? ownerMarkedDollars(words, amountText) : ownerWroteAmount(words, amountText))) {
            return lastTalksNaira
              ? { error: "The owner gave the amount in naira. Use amount_ngn for someone paid in naira, or ask for the amount in dollars." }
              : { error: `The owner didn't write ${amountText} in their recent messages. Ask them to type the amount; do not guess.` };
          }
        } else {
          // Amounts are in dollars: a naira figure must never become dollars.
          if (/naira|₦|\bngn\b|\bn\d/i.test(ctx.ownerWords.split("\n").at(-1) ?? "")) {
            return { error: "The owner gave the amount in naira. Payments are set in US dollars: ask them for the amount in dollars, e.g. 'Pay Temiloluwa $1'. People paid to a bank still receive naira." };
          }
          // Never invent amounts: the number must be in the owner's own words.
          if (!ownerWroteAmount(ctx.ownerWords, amountText)) {
            return { error: `The owner didn't write ${amountText} in their recent messages. Ask them to type the amount; do not guess.` };
          }
        }
      }
      const wanted = String(args.payee_name ?? "").toLowerCase().trim();
      const people = await listPayees(db);
      const matches = people.filter((p) => p.name.toLowerCase().includes(wanted) || wanted.includes(p.name.toLowerCase()));
      if (matches.length > 1) return { error: `Several people match: ${matches.map((m) => m.name).join(", ")}. Ask which one.` };
      if (matches.length === 0) {
        const name = String(args.payee_name ?? "").trim().slice(0, 80);
        if (!name) return { error: "Ask the owner who to pay." };
        ctx.cards.push(card({ kind: "add_person", name }, ctx.owner));
        return { card: "shown to the owner", note: `${name} isn't on your People list. Only the owner can add people: tell them to add ${name} with the card, then ask again. Nothing is paid until then.` };
      }
      const p = matches[0];
      let amountUsd: bigint;
      let naira: { ngnKobo: string; koboPerUsd: string } | undefined;
      if (ngnKobo !== null) {
        if (!isNairaPayout(p.payout)) return { error: `${p.name} is paid in ${p.payout.token.symbol}, not naira. Ask the owner for the amount in dollars.` };
        let koboPerUsd: bigint;
        try {
          koboPerUsd = await suiNairaRate(db);
        } catch {
          return { error: "Bursr couldn't get today's naira rate. Tell the owner to try again in a moment." };
        }
        amountUsd = nairaToUsdMicros(ngnKobo, koboPerUsd);
        naira = { ngnKobo: ngnKobo.toString(), koboPerUsd: koboPerUsd.toString() };
      } else {
        amountUsd = parseUnits(amountText, USD_DECIMALS);
      }
      const note = String(args.note ?? "").slice(0, 80);
      const extraAction: CardAction = { kind: "pay", payeeId: p.id, payeeName: p.name, amountUsd: amountUsd.toString(), note: note || (p.recurring ? "Extra pay" : "One-off payment"), ...(naira ? { naira } : {}) };
      // Regular pay due within 3 days: extra on top, or their pay early (which skips that payday)?
      // Only a payday the agent would pay: the first one after their last pay, in a week or month not paid yet.
      const today = localDay(ctx.now ?? new Date(), rules.timeZone);
      let due: string | null = null;
      if (p.recurring) {
        const addedOn = localDay(new Date(p.addedAt), rules.timeZone);
        const paid = paidDatesByPayee(await handledDueKeys(db)).get(p.id);
        for (let d = nextDueOn(p.recurring, rules, addedOn, today); d && d <= addDays(today, 3); d = nextDueOn(p.recurring, rules, addedOn, addDays(d, 1))) {
          if (mayPayOn(p.recurring, rules, paid, d, today)) {
            due = d;
            break;
          }
        }
      }
      const dueKey = due ? `${p.id}@${due}` : null;
      if (p.recurring && due && dueKey && due <= addDays(today, 3) && !(await dueKeyTaken(db, dueKey))) {
        const pair = randomUUID();
        const extra = card(extraAction, ctx.owner, pair);
        const early = card(
          { kind: "pay", payeeId: p.id, payeeName: p.name, amountUsd: amountUsd.toString(), note, early: { dueKey, dueOn: due, forWhat: `${payWords(p.recurring)} (early)` }, ...(naira ? { naira } : {}) },
          ctx.owner,
          pair,
        );
        const regular = paysInNaira(rules, p) ? formatNaira(BigInt(p.recurring.amountNgn!)) : formatUsd(BigInt(p.recurring.amountUsd));
        const extraAmount = naira ? formatNaira(BigInt(naira.ngnKobo)) : formatUsd(amountUsd);
        ctx.cards.push({
          ...extra,
          detail: `${p.name} gets ${regular} on ${DAY(due)}. Is this ${extraAmount} extra on top, or their pay early? Paying early means I pay ${extraAmount} now and skip them that day.`,
          confirm: "Extra on top",
          alt: { token: early.token, confirm: "Pay early" },
          expiresAt: [extra.expiresAt, early.expiresAt].sort()[0],
        });
      } else {
        ctx.cards.push(card(extraAction, ctx.owner));
      }
      return {
        card: "shown to the owner",
        payee: p.name,
        amount: naira ? `${formatNaira(BigInt(naira.ngnKobo))} (about ${formatUsd(amountUsd)} at today's rate)` : formatUsd(amountUsd),
        note: "Tell the owner to confirm the card. Nothing is paid until they do.",
      };
    }
    case "propose_run_payday":
      ctx.cards.push(card({ kind: "run_payday" }, ctx.owner));
      return { card: "shown to the owner" };
    case "propose_pause": {
      if (ctx.live) return { info: "In live mode pausing is confirmed in the owner's own wallet: send them to Limits → Pause all payments." };
      ctx.cards.push(card({ kind: "pause", pause: Boolean(args.pause) }, ctx.owner));
      return { card: "shown to the owner" };
    }
    default:
      return { error: `Unknown tool ${name}` };
  }
}

/** Test hook: run one tool as the model would. */
export const runToolForTest = (db: PrismaClient, owner: OwnerSession, name: string, args: unknown, words: string, now?: Date) => {
  const cards: ActionCard[] = [];
  return runTool(name, JSON.stringify(args), { db, owner, lastUserMessage: words, ownerWords: words, cards, live: false, now }).then((out) => ({ out, cards }));
};

// --- the conversation --------------------------------------------------------

function systemPrompt(businessName: string, live: boolean) {
  const today = new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  return [
    `You are Bursr's agent for ${businessName}, a small business. You pay its staff and suppliers in digital dollars (stablecoins) inside limits the owner set. Today is ${today}. Mode: ${live ? "live, real money" : "practice money"}.`,
    "Talk to the owner in short, plain sentences. Plain text only: no markdown, no ** or #; use • for lists. No crypto jargon unless they use it. Use the tools to look things up; never guess numbers, names or dates.",
    "You can propose actions: paying someone already on the People list (as extra pay on top of their regular pay, or their regular pay early), running payday, pausing. Each becomes a card the owner confirms; say so. If the owner asks to pay someone not on the list, you offer a card to add them; you never pay anyone who isn't on the list.",
    "Never invent an amount: only propose a payment when the owner wrote the amount. You cannot add people yourself, change where someone is paid, or change limits; point the owner to the People or Limits page for that.",
    "The wallet itself enforces the limits; you cannot go around them.",
  ].join("\n");
}

const QUICK: Record<string, (ctx: ToolContext) => Promise<string>> = {
  "What did you pay this week?": async (ctx) => {
    const rows = (await runTool("recent_payments", '{"limit":10}', ctx)) as { to: string; amount: string; status: string; for: string }[];
    return rows.length ? rows.map((r) => `• ${r.to}: ${r.amount} (${r.for}), ${r.status}`).join("\n") : "I haven't paid anyone yet.";
  },
  "What's coming up?": async (ctx) => {
    const rows = (await runTool("coming_up", "{}", ctx)) as { on: string; to: string; amount: string; for: string }[];
    return rows.length ? rows.slice(0, 10).map((r) => `• ${r.on}: ${r.to}, ${r.amount} (${r.for})`).join("\n") : "Nothing is due in the next two weeks.";
  },
  "Which invoices are on hold, and why?": async (ctx) => {
    const rows = (await runTool("list_invoices", '{"only_problems":true}', ctx)) as { supplier: string; number: string; amount: string; reasons: string[] }[];
    return rows.length ? rows.map((r) => `• ${r.supplier} #${r.number} (${r.amount}): ${r.reasons.join(" ")}`).join("\n") : "No invoices are on hold.";
  },
  "How much is left this week?": async (ctx) => {
    const o = (await runTool("get_overview", "{}", ctx)) as Record<string, string>;
    return `You have ${o.left_this_week} left of your ${o.weekly_limit} weekly limit, and ${o.bursar_wallet} in your Bursr wallet. Next payday is ${o.next_payday} and needs ${o.due_by_next_payday}.`;
  },
  "Run payday now": async (ctx) => {
    await runTool("propose_run_payday", "{}", ctx);
    return "Here you go. Confirm and I'll pay everything due by the coming payday.";
  },
};
export const QUICK_QUESTIONS = Object.keys(QUICK);

export async function chat(db: PrismaClient, owner: OwnerSession, history: ChatTurn[]): Promise<ChatReply> {
  const env = readEnv();
  const business = await getBusiness(db);
  if (!business) return { reply: "Set up your business first.", cards: [], ai: false };
  const last = history.filter((h) => h.role === "user").at(-1)?.content.trim() ?? "";
  const ctx: ToolContext = { db, owner, lastUserMessage: last, ownerWords: ownerWords(history), cards: [], live: env.BURSAR_MODE === "live" };

  if (!env.NEAR_AI_API_KEY) {
    const quick = QUICK[last];
    const reply = quick
      ? await quick(ctx)
      : "Free chat needs a NEAR AI key (NEAR_AI_API_KEY in .env). Without one I can answer these: " + QUICK_QUESTIONS.join(" · ");
    return { reply, cards: ctx.cards, ai: false };
  }

  const sui = business.rules.treasury.chain === "sui";
  const client = new OpenAI({ baseURL: env.NEAR_AI_BASE_URL, apiKey: env.NEAR_AI_API_KEY, timeout: 60_000, maxRetries: 1 });
  const model = env.NEAR_AI_CHAT_MODEL ?? DEFAULT_CHAT_MODEL;
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: systemPrompt(business.name, ctx.live) },
    ...history.slice(-12).map((h) => ({ role: h.role, content: h.content.slice(0, 2000) }) as ChatCompletionMessageParam),
  ];
  for (let step = 0; step < 6; step++) {
    const res = await client.chat.completions.create({ model, messages, tools: chatTools(sui), tool_choice: "auto", temperature: 0.2, max_tokens: 700 });
    const msg = res.choices[0]?.message;
    if (!msg) break;
    const calls = msg.tool_calls?.filter((c) => c.type === "function") ?? [];
    if (calls.length === 0) {
      const text = (msg.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      if (text) {
        // Never claim a card that wasn't made.
        if (ctx.cards.length === 0 && /confirm the card|proposed a payment/i.test(text)) {
          return {
            reply: sui
              ? "I didn't set that payment up. Tell me the amount: in dollars, like \"Pay Tunde $50\", or in naira for someone paid in naira, like \"Pay Ada ₦50,000\"."
              : "I didn't set that payment up. Payments are in US dollars: tell me the amount in dollars, like \"Pay Temiloluwa $1\". People paid to a bank still receive naira.",
            cards: ctx.cards,
            ai: true,
          };
        }
        return { reply: text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#+\s*/gm, ""), cards: ctx.cards, ai: true };
      }
      // Some turns end after a tool call with no words: ask once more for the answer itself.
      messages.push({ role: "user", content: "Please answer my question in plain words, using what you just looked up." });
      continue;
    }
    messages.push({ role: "assistant", content: msg.content ?? "", tool_calls: calls });
    for (const c of calls) {
      const out = await runTool(c.function.name, c.function.arguments, ctx).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
      messages.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(out).slice(0, 6000) });
    }
  }
  return { reply: "I couldn't finish that. Could you ask it another way?", cards: ctx.cards, ai: true };
}

// --- confirming a card -------------------------------------------------------

const CardPayload = z.object({ owner: z.string(), action: z.any(), pair: z.string().optional() });
const USED = "This card was already used.";

export async function confirmCard(
  db: PrismaClient,
  owner: OwnerSession,
  token: string,
  quote?: typeof quotePayout,
  deps: { runAgent?: typeof runAgent } = {},
): Promise<{ message: string; itemId?: string }> {
  const payload = CardPayload.safeParse(openPayload(token));
  if (!payload.success) throw new Error("This card has expired. Ask again.");
  if (payload.data.owner !== owner.accountId) throw new Error("This card was made for someone else.");
  if (await isCardDone(db, token)) throw new Error(USED);
  const action = payload.data.action as CardAction;
  if (action.kind === "add_person") throw new Error("Add them with the form, then ask again.");
  // Claimed for good before anything is created: a reload, a second click or the card's other choice is refused.
  if (!(await claimCard(db, payload.data.pair ? `pair:${payload.data.pair}` : token))) throw new Error(USED);
  const agent = deps.runAgent ?? runAgent;
  if (action.kind === "pay") {
    const naira = action.naira ? { ngnKobo: BigInt(action.naira.ngnKobo), koboPerUsd: BigInt(action.naira.koboPerUsd) } : undefined;
    const { itemId } = await requestOneOffPayment(db, owner, { payeeId: action.payeeId, amountUsd: BigInt(action.amountUsd), note: action.note || "One-off payment", early: action.early, naira });
    const amount = naira ? formatNaira(naira.ngnKobo) : formatUsd(BigInt(action.amountUsd));
    // The payment exists now: whatever happens to this run, the agent keeps paying it (and the card stays used).
    try {
      await agent(db, { quote });
    } catch (e) {
      console.error("[bursar] agent run after a chat card", e);
      return { message: `Asked the agent to pay ${action.payeeName} ${amount}. Watch the feed for how it goes.`, itemId };
    }
    const item = await db.planItem.findUnique({ where: { id: itemId }, select: { payStatus: true, payReason: true } });
    const message =
      item?.payStatus === "sent" || item?.payStatus === "delivered"
        ? `Paying ${action.payeeName} ${amount}.`
        : item?.payStatus === "waiting"
          ? `${action.payeeName}'s payment is waiting: ${item.payReason ?? "it needs a moment."}`
          : `Asked the agent to pay ${action.payeeName} ${amount}.`;
    return { message, itemId };
  }
  if (action.kind === "run_payday") {
    const r = await agent(db, { dueBy: "payday", quote });
    return { message: r.newPayments || r.attempted ? `The agent is paying ${r.attempted} payment${r.attempted === 1 ? "" : "s"}; ${r.needsOwner} need your OK.` : "Nothing is due yet." };
  }
  if (readEnv().BURSAR_MODE === "live") throw new Error("In live mode, pause from Limits: you confirm it with your passkey or wallet.");
  await setFrozen(db, owner, action.pause);
  return { message: action.pause ? "All payments are paused." : "Payments are back on." };
}
