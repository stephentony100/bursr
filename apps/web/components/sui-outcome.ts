import { friendlyError } from "@/lib/errors";
import type { SuiCashOutView } from "@/lib/sui-cash-out";
import { LINQ_UNCLEAR_WORDS, SUI_SETUP_STILL_PENDING, SUI_UNCONFIRMED, SUI_UNRECORDED } from "@/lib/sui-words";
import type { SuiOwnerKind, SuiOwnerResult } from "./wallet";

// Sui edition: what the owner sees after approving with their passkey
// (components/wallet.ts suiOwnerAction / approveSui). Pure, for the screens
// and their tests.
//
// - done: the change is in force; say what changed.
// - unknown: it was sent, but the network hasn't confirmed it. It may still go
//   through, so never say it failed: say we'll check again (and do).
// - A refusal, or "it went through, but we couldn't record it", comes back
//   from Bursr as an error with plain words: shown as they are.

export type SuiOutcome = { tone: "done" | "waiting"; message: string; checkAgain: boolean };

export const SUI_DONE: Record<SuiOwnerKind, string> = {
  vault_create: "Your Bursr wallet is ready.",
  rules_update: "Done. Your Bursr wallet now follows your changes.",
  agent_freeze: "All payments are paused. Nothing can go out until you turn them back on.",
  agent_unfreeze: "Payments are back on.",
  withdraw: "Done. The money is back in your own wallet.",
  pay_order_owner: "Paid from your Bursr wallet. It's on its way to them.",
  pay_owner: "Paid from your Bursr wallet. It's on its way to them.",
  pay_naira_owner: "Paid from your Bursr wallet. The naira is on its way to their bank.",
  pay_crosschain_owner: "Paid from your Bursr wallet. It's on its way to them through NEAR Intents.",
  rate_update: "Done. The agent pays it at today's rate now.",
  cash_out: "Sent from your Bursr wallet. The naira is on its way to your bank.",
};

export const SUI_WAITING = "We couldn't confirm it yet. We'll check again.";
/** After checking for a while with no answer. */
export const SUI_STILL_WAITING = "We still couldn't confirm it. Refresh this page in a few minutes to see if it went through. Don't approve it again until then.";

export function suiOutcome(kind: SuiOwnerKind, result: SuiOwnerResult): SuiOutcome {
  if (result.state === "done") return { tone: "done", message: SUI_DONE[kind], checkAgain: false };
  return { tone: "waiting", message: SUI_WAITING, checkAgain: true };
}

/** The approval card's title for each kind. */
export const SUI_APPROVE_TITLES: Record<SuiOwnerKind, string> = {
  vault_create: "Create your Bursr wallet",
  rules_update: "Confirm my changes",
  agent_freeze: "Pause all payments",
  agent_unfreeze: "Turn payments back on",
  withdraw: "Move money back to my wallet",
  pay_order_owner: "Pay it yourself",
  pay_owner: "Pay it yourself",
  pay_naira_owner: "Pay it yourself, in naira",
  pay_crosschain_owner: "Pay it yourself, on their chain",
  rate_update: "Pay it at today's rate",
  cash_out: "Cash out to my bank",
};

/** How often, and for how long, an unconfirmed approval is checked again (Bursr remembers it for 10 minutes). */
export const SUI_CHECK_EVERY_MS = 10_000;
export const SUI_CHECK_TRIES = 30;

// --- when it throws -------------------------------------------------------------

const PROMPT_CLOSED = /NotAllowedError|timed out or was not allowed|closed the passkey prompt|cancel(l)?ed/i;

const messageOf = (e: unknown) => (e instanceof Error ? `${e.name} ${e.message}` : String(e));

/**
 * What the screen does with an approval that threw. A closed or cancelled
 * passkey prompt keeps the card (the same approval can still be signed); any
 * other error closes it, because that approval can't work again. "It went
 * through, but we couldn't record it" is information, not an error.
 */
export function suiErrorView(e: unknown): { tone: "error" | "info"; message: string; keepCard: boolean } {
  const message = friendlyError(e);
  if (message === SUI_UNRECORDED) return { tone: "info", message, keepCard: false };
  return { tone: "error", message, keepCard: PROMPT_CLOSED.test(messageOf(e)) };
}

/**
 * A saved change confirmed in the same tap (components/forms.tsx
 * confirmIfNeeded) that didn't finish, in the Sui edition. Returns the words
 * for the cases the usual "saved, but not confirmed yet: confirm it from the
 * bar" would get wrong, or null for the usual words.
 */
export function suiSavedWords(e: unknown): { ok: boolean; message: string } | null {
  const message = e instanceof Error ? e.message : String(e);
  if (message === SUI_SETUP_STILL_PENDING) return { ok: true, message: "Your Bursr wallet is still being set up. Your change is saved and will be confirmed after." };
  if (message === SUI_UNCONFIRMED) {
    return { ok: true, message: "Saved and sent. We couldn't confirm it yet. Don't approve it again: refresh this page in a few minutes to see it." };
  }
  if (message === SUI_UNRECORDED) return { ok: true, message };
  return null;
}

// --- a cash-out to the owner's bank, after the approval ----------------------------------

/** What the owner reads about a Sui cash-out at each step (lib/sui-cash-out.ts states). */
export function suiCashOutWords(o: SuiCashOutView): { tone: "ok" | "waiting" | "refuse"; text: string } | null {
  const to = `your ${o.bankName ?? "bank"} account${o.accountName ? ` (${o.accountName})` : ""}`;
  // Sent, but the network hasn't confirmed it yet: never "Sent" until it has.
  if (o.status === "paying" && o.checking) return { tone: "waiting", text: "Checking that it went through…" };
  if (o.status === "paying") return { tone: "waiting", text: `Sent. ${o.ngn} is on its way to ${to}.${o.practice ? " (Practice: no naira moves.)" : ""}` };
  if (o.status === "done") return { tone: "ok", text: `${o.ngn} reached ${to}.${o.practice ? " (Practice: no naira moves.)" : ""}` };
  // The naira service hasn't confirmed the bank payment (lib/sui-cash-out.ts "held"): checked hourly, never "failed".
  if (o.status === "held") return { tone: "waiting", text: LINQ_UNCLEAR_WORDS };
  if (o.status === "refunded") return { tone: "refuse", text: `Your bank payout failed. The ${o.usd} came back to your Bursr wallet.` };
  if (o.status === "failed") return { tone: "refuse", text: "This cash-out didn't go through. Any money the naira service sends back goes into your Bursr wallet." };
  if (o.status === "expired") return { tone: "refuse", text: "This quote ran out of time, so nothing was sent. Start again for a fresh one." };
  return null;
}
