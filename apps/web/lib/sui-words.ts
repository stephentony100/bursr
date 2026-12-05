// Sui edition: the server's words the screens recognise, in one place so the
// browser can tell them apart without guessing. No imports: safe in the
// browser and on the server.

/** A setup was sent but the network hasn't confirmed it: nothing else can be approved yet. */
export const SUI_SETUP_STILL_PENDING = "Your Bursr wallet is still being set up. Check again in a minute.";

/** It happened on the network; only Bursr's record of it failed. Never "nothing changed". */
export const SUI_UNRECORDED = "It went through, but we couldn't record it. Refresh to see it.";

/** Sent, but the network hasn't confirmed it yet (components/wallet.ts signAndSubmitIntent). */
export const SUI_UNCONFIRMED = "We couldn't confirm this yet. It may still go through: check again in a minute.";
