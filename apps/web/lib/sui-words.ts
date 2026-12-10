// Sui edition: the server's words the screens recognise, in one place so the
// browser can tell them apart without guessing. No imports: safe in the
// browser and on the server.

/** A setup was sent but the network hasn't confirmed it: nothing else can be approved yet. */
export const SUI_SETUP_STILL_PENDING = "Your Bursr wallet is still being set up. Check again in a minute.";

/** It happened on the network; only Bursr's record of it failed. Never "nothing changed". */
export const SUI_UNRECORDED = "It went through, but we couldn't record it. Refresh to see it.";

/** Sent, but the network hasn't confirmed it yet (components/wallet.ts signAndSubmitIntent). */
export const SUI_UNCONFIRMED = "We couldn't confirm this yet. It may still go through: check again in a minute.";

/** A naira payout or cash-out the naira service (Linq) hasn't confirmed after the wallet paid it (lib/sui-naira.ts LINQ_UNCLEAR). */
export const LINQ_UNCLEAR_WORDS = "Bursr sent the money to the naira service, but it hasn't confirmed the bank payment. Bursr is checking. Don't pay again yet.";
