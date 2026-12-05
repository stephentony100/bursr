"use client";

import { ShieldCheck } from "@phosphor-icons/react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { SUI_EDITION } from "@/lib/edition";
import { friendlyError } from "@/lib/errors";
import { SuiApprovalCard } from "./sui-approval-card";
import { useSuiApproval } from "./use-sui-approval";
import { prepareIntent, signAndSubmitIntent, type PreparedIntent } from "./wallet";

// Live mode, on every page: changes the owner made that their wallet hasn't
// locked into the agent's wallet yet. Confirm from wherever you are: the
// first tap prepares the change, the second opens the wallet (browsers only
// let a wallet open from a tap).
// Sui edition: the same two taps with the owner's passkey. The first shows
// Bursr's plain summary of the change; the second approves it (SuiChangesBar).

export function PendingChangesBar({ lines, onlyTighter, withPasskey }: { lines: string[]; onlyTighter: boolean; /** The agent's wallet is owned by a passkey, not a wallet app. */ withPasskey: boolean }) {
  if (SUI_EDITION) return <SuiChangesBar lines={lines} onlyTighter={onlyTighter} />;
  return <WalletChangesBar lines={lines} onlyTighter={onlyTighter} withPasskey={withPasskey} />;
}

function WalletChangesBar({ lines, onlyTighter, withPasskey }: { lines: string[]; onlyTighter: boolean; withPasskey: boolean }) {
  const key = withPasskey ? "passkey" : "wallet";
  const router = useRouter();
  const [prepared, setPrepared] = useState<PreparedIntent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function act(fn: () => Promise<void>) {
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

  if (done) {
    return (
      <p role="status" className="border-b border-ledger/30 bg-ledger-soft px-4 py-3 text-sm sm:px-8">
        Done. Your agent&apos;s wallet now follows your changes.
      </p>
    );
  }

  return (
    <section aria-label="Changes to confirm" className="border-b border-hold/30 bg-hold-soft/70 px-4 py-3 sm:px-8">
      <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 text-sm">
          <p className="flex items-center gap-2 font-semibold">
            <ShieldCheck size={16} weight="bold" aria-hidden className="text-hold" />
            {lines.length === 1 ? `1 change to confirm with your ${key}` : `${lines.length} changes to confirm with your ${key}`}: {lines.join(" · ")}
          </p>
          <p className="text-muted">
            {onlyTighter
              ? "Bursr already follows this. Confirming locks it into your agent's wallet too."
              : "New people and higher limits take effect once you confirm. Until then your agent won't use them."}
          </p>
          {error && (
            <p role="alert" className="mt-1 text-refuse">
              {error}
            </p>
          )}
        </div>
        {prepared ? (
          <button
            onClick={() =>
              act(async () => {
                await signAndSubmitIntent(prepared);
                setPrepared(null);
                setDone(true);
                router.refresh();
              })
            }
            disabled={busy}
            className="rounded-xl bg-ledger px-4 py-2 text-sm font-semibold text-white hover:bg-indigo disabled:opacity-60"
          >
            {busy ? (withPasskey ? "Check the passkey prompt…" : "Check your wallet app…") : withPasskey ? "Use my passkey to confirm" : "Open my wallet to confirm"}
          </button>
        ) : (
          <button
            onClick={() => act(async () => setPrepared(await prepareIntent("policy_update")))}
            disabled={busy}
            className="rounded-xl bg-ledger px-4 py-2 text-sm font-semibold text-white hover:bg-indigo disabled:opacity-60"
          >
            {busy ? "Preparing…" : `Confirm with my ${key}`}
          </button>
        )}
      </div>
    </section>
  );
}

/** Sui edition: confirm with the passkey; Bursr pays the network fee. */
function SuiChangesBar({ lines, onlyTighter }: { lines: string[]; onlyTighter: boolean }) {
  const a = useSuiApproval();

  if (a.notice?.tone === "done") {
    return (
      <p role="status" className="border-b border-ledger/30 bg-ledger-soft px-4 py-3 text-sm sm:px-8">
        {a.notice.message}
      </p>
    );
  }

  return (
    <section aria-label="Changes to confirm" className="border-b border-hold/30 bg-hold-soft/70 px-4 py-3 sm:px-8">
      <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 text-sm">
          <p className="flex items-center gap-2 font-semibold">
            <ShieldCheck size={16} weight="bold" aria-hidden className="text-hold" />
            {lines.length === 1 ? "1 change to confirm with your passkey" : `${lines.length} changes to confirm with your passkey`}: {lines.join(" · ")}
          </p>
          <p className="text-muted">
            {onlyTighter
              ? "Bursr already follows this. Confirming locks it into your Bursr wallet too."
              : "New people and higher limits take effect once you confirm. Until then your agent won't use them."}
          </p>
          {a.notice && (
            <p role="status" className={`mt-1 ${a.notice.tone === "waiting" ? "text-hold" : "text-ink"}`}>
              {a.notice.message}
            </p>
          )}
          {a.error && (
            <p role="alert" className="mt-1 text-refuse">
              {a.error}
            </p>
          )}
        </div>
        {!a.prepared && (
          <button
            onClick={() => a.prepare("rules_update")}
            disabled={a.locked}
            className="rounded-xl bg-ledger px-4 py-2 text-sm font-semibold text-white hover:bg-indigo disabled:opacity-60"
          >
            {a.busy ? "Preparing…" : a.checking ? "Checking…" : "Confirm with my passkey"}
          </button>
        )}
      </div>
      {a.prepared && (
        <div className="mx-auto mt-3 w-full max-w-7xl">
          <SuiApprovalCard prepared={a.prepared} busy={a.busy} onApprove={a.approve} onCancel={a.cancel} />
        </div>
      )}
    </section>
  );
}
