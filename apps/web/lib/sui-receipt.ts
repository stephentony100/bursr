import type { SuiNetwork } from "./sui-network";

// Sui edition: turns a paid plan item's `references` (lib/pay.ts,
// lib/agent-account/sui.ts, lib/sui-owner-pay.ts) into a receipt for the
// screen. Pure: it only reads the references it is given.
//
// Ref shapes it recognises (see those files for how each one is written):
//   `<digest>` or `<digest>@<maxEpoch>`  the vault's own Sui transaction
//   `tx:<digest-or-hash>`                after settle(); on Sui itself unless
//                                         a `1click:` ref is also present, in
//                                         which case it's 1Click's own record
//                                         of the destination chain's transaction
//   `already-paid:<hex>`                 an earlier try already paid this key;
//                                         nothing to link to
//   `1click:<depositAddress>`            paid through NEAR Intents 1Click; the
//                                         deposit address itself isn't shown
//   `txurl:<https url>`                  1Click's explorer link for the
//                                         destination chain's transaction; shown
//                                         as its link, and only if it is https
//   (no refs at all)                     the owner paid it outside Bursr

export interface SuiWalletReceipt {
  digest: string;
  url: string;
}

export interface SuiDestinationReceipt {
  hash: string;
  url?: string;
}

export interface SuiReceipt {
  wallet?: SuiWalletReceipt;
  destination?: SuiDestinationReceipt;
  kind: "paid" | "already" | "outside" | "none";
}

const ALREADY_PAID = "already-paid:";
const ONECLICK_REF = "1click:";
const TX_PREFIX = "tx:";
const TX_URL_PREFIX = "txurl:";

/** An https link, as given, or null: never any other scheme (no `javascript:` or `data:` link can reach the page). */
function httpsLink(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.hostname ? u.href : null;
  } catch {
    return null;
  }
}

// A Sui transaction digest: 32 bytes, base58-encoded (the base58 alphabet
// drops 0, O, I and l), which comes out to 43 or 44 characters.
const SUI_DIGEST = /^[1-9A-HJ-NP-Za-km-z]{43,44}$/;

/** Strips a trailing `@<maxEpoch>`, if there is one. */
function withoutEpoch(ref: string): string {
  const at = ref.indexOf("@");
  return at === -1 ? ref : ref.slice(0, at);
}

export function suiReceipt(references: string[], network: Pick<SuiNetwork, "explorer">): SuiReceipt {
  if (references.length === 0) return { kind: "outside" };
  if (references.some((r) => r.startsWith(ALREADY_PAID))) return { kind: "already" };

  const crossChain = references.some((r) => r.startsWith(ONECLICK_REF));
  let wallet: SuiWalletReceipt | undefined;
  let destination: SuiDestinationReceipt | undefined;
  let destinationUrl: string | null = null;

  for (const ref of references) {
    if (ref.startsWith(ONECLICK_REF)) continue; // the deposit address itself: nothing to link to
    if (ref.startsWith(TX_URL_PREFIX)) {
      if (!destinationUrl) destinationUrl = httpsLink(ref.slice(TX_URL_PREFIX.length));
      continue;
    }

    if (ref.startsWith(TX_PREFIX)) {
      const hash = ref.slice(TX_PREFIX.length);
      if (crossChain) {
        // 1Click's record of the destination chain's transaction: another chain, so there's no Sui link for it.
        if (!destination) destination = { hash };
      } else if (!wallet && SUI_DIGEST.test(hash)) {
        wallet = { digest: hash, url: network.explorer("tx", hash) };
      }
      continue;
    }

    const digest = withoutEpoch(ref);
    if (!wallet && SUI_DIGEST.test(digest)) wallet = { digest, url: network.explorer("tx", digest) };
  }

  if (destination && destinationUrl) destination = { ...destination, url: destinationUrl };
  if (!wallet && !destination) return { kind: "none" };
  return { kind: "paid", ...(wallet ? { wallet } : {}), ...(destination ? { destination } : {}) };
}
