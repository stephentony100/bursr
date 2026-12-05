"use client";

import { Fingerprint } from "@phosphor-icons/react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { friendlyError } from "@/lib/errors";
import { suiSignIn, suiSignUp } from "./sui-passkey";

// Sui edition: the way in for everyone, with no wallet app. A new owner makes
// a passkey (Face ID, fingerprint or the device PIN), which becomes their
// account on Sui; a returning owner signs in with it (components/sui-passkey.ts).
// `onWallet` shows the Sui wallet list for people who'd rather connect one.
// Mirrors the Stellar edition's PasskeyDoor.

export function SuiPasskeyDoor({ next, onWallet }: { next: string; onWallet: () => void }) {
  const router = useRouter();
  const [busy, setBusy] = useState<"new" | "back" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function go(kind: "new" | "back") {
    setBusy(kind);
    setError(null);
    try {
      await (kind === "new" ? suiSignUp() : suiSignIn());
      router.replace(next);
      router.refresh();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="max-w-md">
      <button
        onClick={() => go("new")}
        disabled={busy !== null}
        className="flex w-full items-center justify-center gap-2 rounded-xl bg-ledger px-4 py-3 font-semibold text-white hover:bg-indigo disabled:opacity-60"
      >
        <Fingerprint size={20} aria-hidden />
        {busy === "new" ? "Check your device…" : "Create your Bursr wallet with a passkey"}
      </button>
      <p className="mt-2 text-sm text-muted">You&apos;ll be asked twice: once to make the passkey, once to sign in with it.</p>
      <button
        onClick={() => go("back")}
        disabled={busy !== null}
        className="mt-3 w-full rounded-xl border border-line px-4 py-3 font-semibold hover:border-ink/40 disabled:opacity-60"
      >
        {busy === "back" ? "Check your device…" : "Sign in with your passkey"}
      </button>
      <p className="mt-3 text-sm text-muted">
        Bursr uses a passkey: your Face ID, fingerprint or phone PIN. No app to install, nothing to write down. Save it to iCloud Keychain or Google Password Manager so you can use it on your
        other devices.
      </p>

      {error && (
        <p role="alert" className="mt-3 text-sm text-refuse">
          {error}
        </p>
      )}

      <button onClick={onWallet} disabled={busy !== null} className="mt-5 text-sm text-muted underline hover:text-ink">
        Use a Sui wallet instead
      </button>
    </div>
  );
}
