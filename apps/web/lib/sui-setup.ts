import { SUI_PENDING_BACKEND } from "./sui-state";

// Sui edition screens: which state the owner's Bursr wallet is in, from what
// Bursr has recorded. Pure, so the welcome page, the Limits page and the
// pending-changes bar agree (and it is tested without a browser).

/**
 * - `create`: no Bursr wallet yet. Offer "Create your Bursr wallet".
 * - `setting_up`: the setup was sent but the network hasn't confirmed it
 *   (backend "sui-pending"). Say it's being set up; never offer a second Create.
 * - `confirm`: the wallet exists, and the owner changed rules or people it
 *   doesn't hold yet.
 * - `ready`: the wallet exists and holds everything.
 */
export type SuiSetupView = "create" | "setting_up" | "confirm" | "ready";

export function suiSetupView(record: { backend: string } | null, needsSigning: boolean): SuiSetupView {
  if (!record) return "create";
  if (record.backend === SUI_PENDING_BACKEND) return "setting_up";
  return needsSigning ? "confirm" : "ready";
}

/** A setup sent but not confirmed: the wallet can't be used, changed or paused yet. */
export function suiSetupPending(record: { backend: string } | null): boolean {
  return record?.backend === SUI_PENDING_BACKEND;
}

/** How long a setup can wait for the network before the screen says it's taking longer than usual. */
export const SUI_SETUP_SLOW_MS = 20 * 60 * 1000;

export function suiSetupSlow(sentAt: Date, now = new Date()): boolean {
  return now.getTime() - sentAt.getTime() > SUI_SETUP_SLOW_MS;
}

/** The welcome steps' titles in the Sui edition: a passkey, not a wallet app, and the last setup step creates the Bursr wallet. */
export const SUI_STEP_TITLES = {
  wallet: "Your passkey",
  agent: "Create your Bursr wallet",
} as const;
