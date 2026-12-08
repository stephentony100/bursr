"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { suiApprovalLock } from "./sui-approval-lock";
import { SUI_CHECK_EVERY_MS, SUI_CHECK_TRIES, SUI_STILL_WAITING, suiErrorView, suiOutcome } from "./sui-outcome";
import { approveSui, cancelSui, prepareSui, suiApprovalHolds, type PreparedSui, type SuiOwnerKind, type SuiOwnerResult } from "./wallet";

// Sui edition: one owner approval on screen, in two taps (browsers only open
// a passkey prompt from a tap). The first prepares it and shows its plain
// summary; the second asks the passkey and sends it. Shared by the Bursr
// wallet panel and the pending-changes bar, which take turns: one approval at
// a time per page (components/sui-approval-lock.ts).
//
// - done: says what changed and refreshes the page.
// - unknown: "We couldn't confirm it yet. We'll check again.", then it asks
//   Bursr again every few seconds (Bursr only checks; it never sends twice).
//   Until there's an answer nothing else can be approved here, so the owner
//   is never invited to approve it a second time. A setup isn't checked here:
//   the page shows it's being set up and checks by itself.
// - refused: Bursr's plain words, as an error. The card closes, unless the
//   owner only closed the passkey prompt (that approval can still be signed).
// - "it went through, but we couldn't record it": shown as information.

export type SuiNotice = { tone: "done" | "waiting" | "info"; message: string };

export function useSuiApproval({ afterSetup }: { /** Called when a setup was sent (done or not yet confirmed), before the page refreshes. */ afterSetup?: () => void } = {}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  /** Sent, not confirmed, and checking stopped without an answer: stays put until the page is reloaded. */
  const [unanswered, setUnanswered] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<SuiNotice | null>(null);
  const [prepared, setPrepared] = useState<PreparedSui | null>(null);
  const id = useRef(Symbol("sui-approval"));
  const alive = useRef(true);
  const otherBusy = useSyncExternalStore(
    suiApprovalLock.subscribe,
    () => suiApprovalLock.heldByOther(id.current),
    () => false,
  );

  useEffect(() => {
    alive.current = true;
    const me = id.current;
    return () => {
      alive.current = false;
      suiApprovalLock.release(me);
    };
  }, []);

  // Holds the page's one approval while a card is open, the passkey is up, or an answer is awaited.
  const active = busy || checking || unanswered || prepared !== null;
  useEffect(() => {
    if (active) suiApprovalLock.claim(id.current);
    else suiApprovalLock.release(id.current);
  }, [active]);

  function fail(e: unknown) {
    const view = suiErrorView(e);
    if (!view.keepCard) setPrepared(null);
    if (view.tone === "info") setNotice({ tone: "info", message: view.message });
    else setError(view.message);
  }

  async function checkAgain(kind: SuiOwnerKind, check: () => Promise<SuiOwnerResult>) {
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
      if (alive.current) {
        setUnanswered(true);
        setNotice({ tone: "waiting", message: SUI_STILL_WAITING });
      }
    } catch (e) {
      if (!alive.current) return;
      setNotice(null);
      fail(e);
    } finally {
      if (alive.current) setChecking(false);
    }
  }

  async function run(fn: () => Promise<void>) {
    if (!suiApprovalLock.claim(id.current)) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  /** `amount`: a withdraw's USDC in smallest units (6 decimals). `itemId`: the payment "Pay it yourself" pays. `orderId`: the cash-out. */
  const prepare = (kind: SuiOwnerKind, amount?: bigint, itemId?: string, orderId?: string) =>
    run(async () => {
      setNotice(null);
      setPrepared(await prepareSui(kind, amount, itemId, orderId));
    });

  /** Closes the card. A payment or cash-out it held goes back to the owner on the server at once (otherwise when it lapses). */
  function cancel() {
    if (prepared && suiApprovalHolds(prepared.kind)) void cancelSui(prepared.correlationId).catch(() => undefined);
    setPrepared(null);
  }

  const approve = () =>
    run(async () => {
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
      if (outcome.checkAgain) {
        // Set before this tap finishes, so the approval stays held while it's checked.
        setChecking(true);
        void checkAgain(kind, check);
      }
    });

  /** For other work in the same box (e.g. signing out): errors in plain words, no approval held. */
  async function guard(fn: () => Promise<void>) {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(suiErrorView(e).message);
    }
  }

  return {
    prepared,
    busy,
    checking,
    /** Nothing new can start here: this one is busy or awaiting an answer, or another approval on the page is. */
    locked: busy || checking || unanswered || otherBusy,
    error,
    notice,
    prepare,
    approve,
    cancel,
    /** The "waiting" notice no longer fits (e.g. the page now shows the wallet being set up, or it's ready). */
    clearWaiting: () => setNotice((n) => (n?.tone === "waiting" ? null : n)),
    guard,
  };
}
