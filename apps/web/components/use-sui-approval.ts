"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { friendlyError } from "@/lib/errors";
import { SUI_CHECK_EVERY_MS, SUI_CHECK_TRIES, SUI_STILL_WAITING, suiOutcome, type SuiOutcome } from "./sui-outcome";
import { approveSui, prepareSui, type PreparedSui, type SuiOwnerKind, type SuiOwnerResult } from "./wallet";

// Sui edition: one owner approval on screen, in two taps (browsers only open
// a passkey prompt from a tap). The first prepares it and shows its plain
// summary; the second asks the passkey and sends it. Shared by the Bursr
// wallet panel and the pending-changes bar.
//
// - done: says what changed and refreshes the page.
// - unknown: "We couldn't confirm it yet. We'll check again.", then it asks
//   Bursr again every few seconds (Bursr only checks; it never sends twice).
//   A setup isn't checked here: the page shows it's being set up and checks.
// - refused, or "it went through, but we couldn't record it": Bursr's plain
//   words, shown as the error.

export function useSuiApproval({ afterSetup }: { /** Called when a setup was sent (done or not yet confirmed), before the page refreshes. */ afterSetup?: () => void } = {}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Pick<SuiOutcome, "tone" | "message"> | null>(null);
  const [prepared, setPrepared] = useState<PreparedSui | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function guard(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }

  async function checkAgain(kind: SuiOwnerKind, check: () => Promise<SuiOwnerResult>) {
    setChecking(true);
    try {
      for (let i = 0; i < SUI_CHECK_TRIES; i++) {
        await new Promise((r) => setTimeout(r, SUI_CHECK_EVERY_MS));
        if (!alive.current) return;
        const outcome = suiOutcome(kind, await check());
        if (!outcome.checkAgain) {
          if (!alive.current) return;
          setNotice(outcome);
          router.refresh();
          return;
        }
      }
      if (alive.current) setNotice({ tone: "waiting", message: SUI_STILL_WAITING });
    } catch (e) {
      if (!alive.current) return;
      setNotice(null);
      setError(friendlyError(e));
    } finally {
      if (alive.current) setChecking(false);
    }
  }

  const prepare = (kind: SuiOwnerKind) =>
    guard(async () => {
      setNotice(null);
      setPrepared(await prepareSui(kind));
    });

  const approve = () =>
    guard(async () => {
      if (!prepared) return;
      const kind = prepared.kind;
      const { result, check } = await approveSui(prepared);
      setPrepared(null);
      const outcome = suiOutcome(kind, result);
      if (kind === "vault_create") {
        // Done: the page shows the ready wallet. Unknown: it shows the wallet being set up, and checks by itself.
        if (outcome.checkAgain) setNotice(outcome);
        afterSetup?.();
        router.refresh();
        return;
      }
      setNotice(outcome);
      router.refresh();
      if (outcome.checkAgain) void checkAgain(kind, check);
    });

  return { prepared, busy, checking, error, notice, prepare, approve, cancel: () => setPrepared(null), guard };
}
