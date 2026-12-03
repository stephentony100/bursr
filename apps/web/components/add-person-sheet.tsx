"use client";

import { useRouter } from "next/navigation";
import { useActionState, useEffect, useRef } from "react";
import { addPersonFromChatAction } from "@/app/actions";
import type { FormResult } from "@/app/actions";
import { addPersonOutcome, type AddPersonOutcome } from "@/components/add-person-outcome";
import { confirmIfNeeded } from "@/components/forms";

// "Add Tunde" from a chat card: the People form, over the chat. Only the owner
// adds people; once saved, the sheet closes and (once confirmed) the chat asks the agent again.

export function AddPersonSheet({
  name,
  token,
  fields,
  onDone,
  onClose,
}: {
  name: string;
  /** The add-person card's token, so saving can mark that card done. */
  token: string;
  fields: React.ReactNode;
  /** Called once the person is saved: re-ask the payment, or (wallet confirm dismissed) show `note` in the chat. */
  onDone: (outcome: Extract<AddPersonOutcome, { kind: "added" }>) => void;
  onClose: () => void;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [state, action, pending] = useActionState(async (prev: FormResult, f: FormData) => {
    const saved = await addPersonFromChatAction(prev, f);
    // Live mode: a new payee may need the owner's wallet or passkey to confirm, same tap as
    // the People page. Saved means they're on the list: the sheet closes either way (a second
    // Add would make them twice); the payment is asked again only once the confirm went through.
    const r = await confirmIfNeeded(saved, router);
    const outcome = addPersonOutcome(saved, r);
    if (outcome.kind === "added") onDone(outcome);
    return r;
  }, null);

  useEffect(() => {
    const el = formRef.current?.elements.namedItem("name");
    if (el instanceof HTMLInputElement) el.value = name;
  }, [name]);

  return (
    <div role="dialog" aria-modal="true" aria-label={`Add ${name}`} className="absolute inset-0 z-10 flex flex-col bg-card">
      <div className="flex items-center justify-between border-b border-line px-5 py-3">
        <p className="font-semibold">Add {name}</p>
        <button onClick={onClose} className="text-sm font-semibold text-muted hover:text-ink">
          Close
        </button>
      </div>
      <form ref={formRef} action={action} className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        <input type="hidden" name="cardToken" value={token} />
        {fields}
        {state && !state.ok && (
          <p role="alert" className="text-sm text-refuse">
            {state.message}
          </p>
        )}
        <button disabled={pending} className="rounded-xl bg-ledger px-4 py-2 text-sm font-semibold text-white hover:bg-indigo disabled:opacity-60">
          {pending ? "Saving…" : `Add ${name}`}
        </button>
      </form>
    </div>
  );
}
