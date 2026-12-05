"use client";

import { SUI_APPROVE_TITLES } from "./sui-outcome";
import type { PreparedSui } from "./wallet";

// Sui edition: what the owner is about to approve, in plain words, before the
// passkey prompt opens. The summary comes from Bursr's server
// (lib/sui-owner.ts prepareSuiOwnerTx) and ends "Bursr pays the network fee."

export function SuiApprovalCard({ prepared, busy, onApprove, onCancel }: { prepared: PreparedSui; busy: boolean; onApprove: () => void; onCancel: () => void }) {
  return (
    <div className="rounded-xl border border-line bg-paper p-4 text-sm">
      <p className="font-medium">{SUI_APPROVE_TITLES[prepared.kind]}</p>
      <p className="mt-1">{prepared.summary}</p>
      <p className="mt-2 text-muted">
        Your device will ask for your Face ID, fingerprint or PIN. Please approve before {new Date(prepared.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button onClick={onApprove} disabled={busy} className="rounded-xl bg-ledger px-4 py-2.5 font-semibold text-white hover:bg-indigo disabled:opacity-60">
          {busy ? "Check the passkey prompt…" : "Approve with my passkey"}
        </button>
        <button onClick={onCancel} disabled={busy} className="rounded-xl border border-line px-4 py-2.5 font-semibold hover:bg-card">
          Cancel
        </button>
      </div>
    </div>
  );
}
