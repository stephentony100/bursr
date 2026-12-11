import { randomBytes } from "node:crypto";
import { z } from "zod";
import { addressProblem } from "./address";
import { memoAllowed, NO_MEMO_ON_SUI, normaliseAddress, PayeeCategory, PayeeSchema, type Payout, type PayoutToken, type Rules } from "./domain";
import type { PrismaClient } from "./generated/prisma/client";
import { addPayee, NotOwnerError, requestOneOffPayment } from "./owner-actions";
import type { OwnerSession } from "./owner";
import { getBusiness } from "./store";
import { scoped } from "./tenant";
import { NIGERIAN_BANKS, PRACTICE_BANK } from "./banks";
import { isNairaPayout, NAIRA_BANK, nairaAddress, nairaTicked } from "./naira-payee";
import type { RampProvider } from "./ramp";
import { rampProvider } from "./ramp-orders";

// Invites: the owner sends a link; the person chooses how they want to be paid
// and gives their address. Nothing is payable until the owner approves what
// they sent (and, in live mode, signs the new payee list into the account).
// The person can only fill in their own invite, once, before it expires.

const INVITE_DAYS = 7;
const GROUP_DAYS = 14;
/** The agent's wallet holds up to 256 payout addresses, so a group link takes at most that many answers. */
const GROUP_MAX = 256;
const Recurring = PayeeSchema.shape.recurring;

export interface InviteView {
  id: string;
  token: string;
  name: string;
  category: z.infer<typeof PayeeCategory>;
  recurring: z.infer<typeof Recurring>;
  status: "open" | "submitted" | "approved" | "declined";
  createdAt: Date;
  expiresAt: Date;
  payout: Payout | null;
  submittedAt: Date | null;
  /** The owner chose "When I ask": the person is added as one-time. */
  oneTime: boolean;
  /** "Pay someone once": what to pay them when their details are approved. */
  oneOff: OneOff | null;
  /** One link for many people; `name` is the group's name. */
  group: boolean;
}

export interface OneOff {
  amountUsd: string;
  note: string;
  /** Legacy (Stellar edition): no longer set or acted on; kept so old invite rows stay readable. */
  removeAfterPaid?: boolean;
}

type Row = NonNullable<Awaited<ReturnType<PrismaClient["payeeInvite"]["findUnique"]>>>;
function view(r: Row): InviteView {
  return {
    id: r.id,
    token: r.token,
    name: r.name,
    category: PayeeCategory.parse(r.category),
    recurring: Recurring.parse(JSON.parse(r.recurring)),
    status: r.status as InviteView["status"],
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    payout: r.payout ? (JSON.parse(r.payout) as Payout) : null,
    submittedAt: r.submittedAt,
    oneTime: r.oneTime,
    oneOff: r.oneOff ? (JSON.parse(r.oneOff) as OneOff) : null,
    group: r.group,
  };
}

async function assertOwner(db: PrismaClient, owner: OwnerSession) {
  const business = await getBusiness(db);
  if (!business || business.ownerAccountId !== owner.accountId) throw new NotOwnerError();
  return business;
}

export async function createInvite(
  db: PrismaClient,
  owner: OwnerSession,
  input: { name: string; category: z.infer<typeof PayeeCategory>; recurring: z.infer<typeof Recurring>; oneTime?: boolean; oneOff?: OneOff; group?: boolean },
  now = new Date(),
): Promise<InviteView> {
  const business = await assertOwner(db, owner);
  const name = input.name.trim();
  if (!name) throw new Error(input.group ? "Give the group a name, like Kitchen staff." : "Add their name.");
  // Pay set in naira is for people paid in naira to a bank, in the Sui edition only (lib/naira-pay.ts).
  if (input.recurring?.amountNgn && business.rules.treasury.chain !== "sui") throw new Error("Pay set in naira is part of Bursr on Sui. Set their pay in dollars.");
  const row = await db.payeeInvite.create({
    data: {
      token: randomBytes(18).toString("base64url"),
      name: name.slice(0, 80),
      category: PayeeCategory.parse(input.category),
      recurring: JSON.stringify(Recurring.parse(input.recurring)),
      oneTime: Boolean(input.oneTime),
      expiresAt: new Date(now.getTime() + (input.group ? GROUP_DAYS : INVITE_DAYS) * 24 * 60 * 60_000),
      oneOff: input.oneOff ? JSON.stringify(input.oneOff) : null,
      group: Boolean(input.group),
    },
  });
  await db.auditEvent.create({
    data: {
      kind: "invite_created",
      actor: owner.accountId,
      message: input.group ? `You made a group link for ${name}: each person sends their own details` : `You invited ${name} to share how they want to be paid`,
    },
  });
  return view(row);
}

export async function listInvites(db: PrismaClient): Promise<InviteView[]> {
  const rows = await db.payeeInvite.findMany({ where: { status: { in: ["open", "submitted"] } }, orderBy: { createdAt: "asc" } });
  return rows.map(view);
}

// --- the invited person's side (no sign-in: the link is the key) --------------

export interface PublicInvite {
  businessName: string;
  name: string;
  /** A group link: the person types their own name, and the link stays open for others. */
  group: boolean;
  state: "open" | "sent" | "closed";
  tokens: PayoutToken[];
  /** Whether to offer a memo (not in the Sui edition: domain.ts memoAllowed). */
  memo: boolean;
  /**
   * With a naira provider for this edition: "Naira to a bank" is offered, with these banks (the bank confirms the
   * account's name). `only`: the owner set their pay in naira (Sui), so naira is the only choice. Null: not offered.
   */
  naira: { banks: { code: string; name: string }[]; only: boolean } | null;
}

/**
 * Whether this invite offers naira to a bank, with the provider of its edition:
 * - Stellar: whenever a Stellar naira provider is set up (people paid in naira keep dollar pay there);
 * - Sui: with a Sui provider, for pay that can go to a bank (none, or set in naira; pay set in dollars stays with
 *   wallets, as a Sui naira payee's pay must be set in naira).
 */
function nairaChoice(rules: Rules, recurring: { amountNgn?: string } | null, provider: RampProvider | null): PublicInvite["naira"] {
  const treasuryChain = rules.treasury.chain;
  if (!provider || provider.chain !== treasuryChain) return null;
  const banks = [...(provider.name === "practice" ? [PRACTICE_BANK] : []), ...NIGERIAN_BANKS];
  if (treasuryChain === "stellar") return { banks, only: false };
  // Sui: only while the owner keeps naira ticked in their spending rules.
  if (treasuryChain !== "sui" || !nairaTicked(rules.payoutTokens) || (recurring && !recurring.amountNgn)) return null;
  return { banks, only: Boolean(recurring?.amountNgn) };
}

/** `db` is the unscoped database: the link itself says which business it belongs to. */
export async function publicInvite(db: PrismaClient, token: string, now = new Date(), provider: () => RampProvider | null = rampProvider): Promise<PublicInvite | null> {
  const row = await db.payeeInvite.findUnique({ where: { token } });
  const business = row ? await getBusiness(scoped(db, row.businessId)) : null;
  if (!row || !business) return null;
  const state = row.status === "open" && row.expiresAt > now ? "open" : row.status === "submitted" ? "sent" : "closed";
  const naira = nairaChoice(business.rules, Recurring.parse(JSON.parse(row.recurring)), provider());
  // Naira to a bank, when offered, is its own choice with bank fields (never a "wallet address" for the naira token).
  const tokens = naira?.only ? [] : naira ? business.rules.payoutTokens.filter((t) => !isNairaPayout({ token: t })) : business.rules.payoutTokens;
  return { businessName: business.name, name: row.name, group: row.group, state, tokens, memo: memoAllowed(business.rules.treasury), naira };
}

export async function submitInvite(
  raw: PrismaClient,
  token: string,
  input: { assetId: string; address: string; memo: string; name?: string; bankCode?: string; accountNumber?: string },
  now = new Date(),
  provider: () => RampProvider | null = rampProvider,
) {
  const found = await raw.payeeInvite.findUnique({ where: { token } });
  const db = scoped(raw, found?.businessId ?? "none");
  const row = found;
  const business = await getBusiness(db);
  if (!row || !business || row.status !== "open" || row.expiresAt <= now) throw new Error("This link has expired or was already used. Ask for a new one.");
  let payout: Payout;
  let tokenChoice: PayoutToken;
  const naira = nairaChoice(business.rules, Recurring.parse(JSON.parse(row.recurring)), provider());
  const ramp = naira ? provider() : null;
  if (input.assetId === NAIRA_BANK.assetId && naira && ramp) {
    // Naira to a bank (Stellar or Sui, with that edition's provider): the bank confirms the account's name, which the
    // owner sees before approving. (Without a provider, the naira token falls back to the edition's own list below.)
    const bankCode = (input.bankCode ?? "").trim();
    const accountNumber = (input.accountNumber ?? "").replace(/\D/g, "");
    if (!naira.banks.some((b) => b.code === bankCode)) throw new Error("Pick your bank.");
    if (!/^\d{10}$/.test(accountNumber)) throw new Error("A Nigerian account number has 10 digits.");
    const accountName = await ramp.accountName(bankCode, accountNumber);
    tokenChoice = NAIRA_BANK;
    payout = { token: NAIRA_BANK, address: nairaAddress(bankCode, accountNumber), memo: accountName };
  } else {
    // Pay the owner set in naira can only go to a bank.
    if (naira?.only) throw new Error("Pick your bank: this business pays you in naira.");
    const found = business.rules.payoutTokens.find((t) => t.assetId === input.assetId);
    if (!found) throw new Error("Pick how you want to be paid.");
    tokenChoice = found;
    const problem = addressProblem(tokenChoice.chain, input.address);
    if (problem) throw new Error(problem.replace("Check it with the payee.", "Please check it."));
    if (input.memo.trim() && !memoAllowed(business.rules.treasury)) throw new Error(NO_MEMO_ON_SUI);
    payout = { token: tokenChoice, address: normaliseAddress(input.address), memo: input.memo.trim() || null };
  }
  if (row.group) {
    // A group link stays open: each answer becomes its own entry for the owner to check.
    const name = (input.name ?? "").trim().slice(0, 80);
    if (!name) throw new Error("Please type your name.");
    const answers = await db.payeeInvite.count({ where: { groupId: row.id } });
    if (answers >= GROUP_MAX) throw new Error("This link is full. Ask the business for a new one.");
    await db.payeeInvite.create({
      data: {
        token: randomBytes(18).toString("base64url"),
        name,
        category: row.category,
        recurring: row.recurring,
        oneTime: row.oneTime,
        expiresAt: row.expiresAt,
        status: "submitted",
        payout: JSON.stringify(payout),
        submittedAt: now,
        groupId: row.id,
      },
    });
    await db.auditEvent.create({
      data: { kind: "invite_submitted", actor: "invitee", message: `${name} (${row.name}) sent how they want to be paid (${tokenChoice.symbol} on ${tokenChoice.chain}). It waits for your OK.` },
    });
    return;
  }
  // Only an open invite can be filled in, and only once.
  const done = await db.payeeInvite.updateMany({ where: { id: row.id, status: "open" }, data: { status: "submitted", payout: JSON.stringify(payout), submittedAt: now } });
  if (done.count !== 1) throw new Error("This link was already used.");
  await db.auditEvent.create({
    data: { kind: "invite_submitted", actor: "invitee", message: `${row.name} sent how they want to be paid (${tokenChoice.symbol} on ${tokenChoice.chain}). It waits for your OK.` },
  });
}

// --- the owner decides -------------------------------------------------------

export async function approveInvite(db: PrismaClient, owner: OwnerSession, id: string): Promise<string> {
  await assertOwner(db, owner);
  const row = await db.payeeInvite.findUnique({ where: { id } });
  if (!row || row.status !== "submitted" || !row.payout) throw new Error("There's nothing to approve on this invite.");
  const v = view(row);
  const payeeId = await addPayee(db, owner, { name: v.name, category: v.category, payout: v.payout!, prices: [], recurring: v.recurring, oneTime: v.oneTime || Boolean(v.oneOff) });
  await db.payeeInvite.update({ where: { id }, data: { status: "approved", payeeId } });
  if (v.oneOff) {
    // "Pay someone once": the payment the owner asked for when inviting them.
    await requestOneOffPayment(db, owner, { payeeId, amountUsd: BigInt(v.oneOff.amountUsd), note: v.oneOff.note });
  }
  return payeeId;
}

/** Approves everyone who sent their details; one person's problem doesn't stop the rest. */
export async function approveAllInvites(db: PrismaClient, owner: OwnerSession): Promise<{ approved: number; problems: string[] }> {
  await assertOwner(db, owner);
  const waiting = await db.payeeInvite.findMany({ where: { status: "submitted" }, orderBy: { submittedAt: "asc" } });
  let approved = 0;
  const problems: string[] = [];
  for (const w of waiting) {
    try {
      await approveInvite(db, owner, w.id);
      approved++;
    } catch (e) {
      problems.push(`${w.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { approved, problems };
}

export async function declineInvite(db: PrismaClient, owner: OwnerSession, id: string) {
  await assertOwner(db, owner);
  await db.payeeInvite.updateMany({ where: { id, status: { in: ["open", "submitted"] } }, data: { status: "declined" } });
}
