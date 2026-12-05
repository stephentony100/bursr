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
};

/** How often, and for how long, an unconfirmed approval is checked again (Bursr remembers it for 10 minutes). */
export const SUI_CHECK_EVERY_MS = 10_000;
export const SUI_CHECK_TRIES = 30;
