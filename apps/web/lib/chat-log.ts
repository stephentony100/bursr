import { createHash } from "node:crypto";
import type { ActionCard, ChatTurn } from "./agent/chat";
import type { PrismaClient } from "./generated/prisma/client";

// The owner's conversation with the agent, saved per business so it survives
// leaving the page or switching devices. Card tokens are the signed proposals
// from lib/agent/chat.ts; confirming one records what happened.

export interface SavedLine extends ChatTurn {
  id: string;
  /** When the message was saved (ISO): old cards without their own expiry expire 15 minutes after it. */
  at?: string;
  cards?: ActionCard[];
  done?: Record<string, string>;
}

const KEEP = 60;

export async function chatHistory(db: PrismaClient): Promise<SavedLine[]> {
  const rows = await db.chatMessage.findMany({ orderBy: { at: "desc" }, take: KEEP });
  return rows.reverse().map((r) => ({
    id: r.id,
    at: r.at.toISOString(),
    role: r.role as ChatTurn["role"],
    content: r.content,
    ...(r.cards ? { cards: JSON.parse(r.cards) as ActionCard[] } : {}),
    ...(r.done ? { done: JSON.parse(r.done) as Record<string, string> } : {}),
  }));
}

export async function saveChatTurn(db: PrismaClient, role: ChatTurn["role"], content: string, cards?: ActionCard[]) {
  await db.chatMessage.create({ data: { role, content: content.slice(0, 4000), cards: cards?.length ? JSON.stringify(cards) : null } });
}

/** Records the result of a confirmed card on the reply that offered it. */
export async function markCardDone(db: PrismaClient, token: string, message: string) {
  const rows = await db.chatMessage.findMany({ where: { cards: { contains: token } }, orderBy: { at: "desc" }, take: 1 });
  const row = rows[0];
  if (!row) return;
  const done = { ...(row.done ? (JSON.parse(row.done) as Record<string, string>) : {}), [token]: message };
  await db.chatMessage.update({ where: { id: row.id }, data: { done: JSON.stringify(done) } });
}

/** True once a card has been confirmed (markCardDone recorded it): a card works once. */
export async function isCardDone(db: PrismaClient, token: string): Promise<boolean> {
  const rows = await db.chatMessage.findMany({ where: { cards: { contains: token } }, orderBy: { at: "desc" }, take: 1 });
  const row = rows[0];
  if (!row?.done) return false;
  return token in (JSON.parse(row.done) as Record<string, string>);
}

/**
 * Claims a card for good, before anything is done with it: true the first time,
 * false ever after (a reload, a second tab, the other choice of a two-choice card).
 * One row with a unique key, so two clicks at once can't both win. Kept outside
 * the chat log, so "New chat" can't make a used card work again.
 */
export async function claimCard(db: PrismaClient, id: string): Promise<boolean> {
  const key = `card:${createHash("sha256").update(id).digest("hex")}`;
  try {
    await db.setting.create({ data: { key, value: new Date().toISOString() } });
    return true;
  } catch (e) {
    if ((e as { code?: unknown }).code === "P2002") return false;
    throw e;
  }
}

/** Starts the conversation afresh. Card claims (claimCard) stay, so a used card never works again. */
export async function clearChat(db: PrismaClient) {
  await db.chatMessage.deleteMany({});
}
