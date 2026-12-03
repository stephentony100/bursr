"use client";

import { PaperPlaneRight, Robot, ShieldCheck } from "@phosphor-icons/react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { chatAction, clearChatAction, confirmCardAction, paymentStatusAction } from "@/app/actions";
import { AddPersonSheet } from "@/components/add-person-sheet";
import type { SavedLine } from "@/lib/chat-log";
import type { ActionCard, ChatTurn } from "@/lib/agent/chat";

// The chat with Bursr's agent. Answers come from the agent's tools; any
// action comes back as a card the owner confirms.

type Line = ChatTurn & { cards?: ActionCard[] };

/** A card's live line, once its payment started: Sending… → Paid ✓ (with a receipt link), or Didn't go through. */
type LiveStatus = { status: "sending" | "paid" | "failed" | "waiting"; text: string; receipt: string | null };

export function AgentChat({
  businessName,
  quickQuestions,
  privateModel,
  history = [],
  personFields,
}: {
  businessName: string;
  quickQuestions: string[];
  privateModel: string | null;
  /** The saved conversation (lib/chat-log.ts), oldest first. */
  history?: SavedLine[];
  /** The People form's own fields (server components), for the add-person sheet over the chat. */
  personFields: React.ReactNode;
}) {
  const router = useRouter();
  const greeting: Line = { role: "assistant", content: `Hi, I'm the agent that pays ${businessName}'s people. Ask me what I've paid, what's coming up, or tell me to pay someone.` };
  const [lines, setLines] = useState<Line[]>([greeting, ...history]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Record<string, string>>(() => Object.assign({}, ...history.map((h) => h.done ?? {})));
  const [adding, setAdding] = useState<string | null>(null);
  const [live, setLive] = useState<Record<string, LiveStatus>>({});
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Braces matter: newer browsers return a Promise from scrollIntoView, which must not be the effect's return value.
    end.current?.scrollIntoView({ block: "nearest" });
  }, [lines, busy]);

  async function ask(question: string) {
    const q = question.trim();
    if (!q || busy) return;
    const next: Line[] = [...lines, { role: "user", content: q }];
    setLines(next);
    setText("");
    setBusy(true);
    const r = await chatAction(next.map(({ role, content }) => ({ role, content })));
    setLines([...next, { role: "assistant", content: r.reply, cards: r.cards }]);
    setBusy(false);
  }

  function follow(cardToken: string, itemId: string) {
    const tick = async () => {
      const s = await paymentStatusAction(itemId);
      setLive((l) => ({ ...l, [cardToken]: s }));
      if (s.status === "sending" || s.status === "waiting") setTimeout(tick, 4000);
    };
    void tick();
  }

  async function confirm(c: ActionCard, token: string) {
    if (c.addPerson) return setAdding(c.addPerson);
    const sibling = token === c.token ? c.alt?.token : c.token;
    setDone((d) => ({ ...d, [c.token]: "…", ...(c.alt ? { [c.alt.token]: "…" } : {}) }));
    const r = await confirmCardAction(token, sibling);
    setDone((d) => ({ ...d, [c.token]: r?.message ?? "Done.", ...(c.alt ? { [c.alt.token]: r?.message ?? "Done." } : {}) }));
    if (r?.ok && r.itemId) follow(c.token, r.itemId);
    router.refresh();
  }

  // The add-person card the sheet is open for, so saving it can mark that exact card done.
  const addingCard = adding ? lines.flatMap((l) => l.cards ?? []).find((c) => c.addPerson === adding && !done[c.token]) : undefined;

  function CardView({ c, compact = false }: { c: ActionCard; compact?: boolean }) {
    const status = live[c.token];
    const finished = done[c.token];
    return (
      <div className={`rounded-2xl border border-ledger/40 bg-ledger-soft/60 p-3.5 text-sm ${compact ? "" : "mt-2 max-w-[85%]"}`}>
        <p className="font-semibold">{c.title}</p>
        <p className="text-muted">{c.detail}</p>
        {finished ? (
          <div className="mt-2">
            <p role="status" className="font-medium text-ok">
              {status?.text ?? finished}
            </p>
            {status?.receipt && (
              <a href={status.receipt} target="_blank" rel="noreferrer" className="text-sm font-semibold text-ledger underline">
                Receipt
              </a>
            )}
          </div>
        ) : (
          <div className="mt-2 flex flex-wrap gap-2">
            <button onClick={() => confirm(c, c.token)} className="rounded-xl bg-ledger px-3 py-1.5 font-semibold text-white hover:bg-indigo">
              {c.confirm}
            </button>
            {c.alt && (
              <button onClick={() => confirm(c, c.alt!.token)} className="rounded-xl border border-line bg-card px-3 py-1.5 font-semibold text-ink hover:border-ink/40">
                {c.alt.confirm}
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  const waiting = lines.flatMap((l) => l.cards ?? []).filter((c) => !done[c.token]).reverse();

  return (
    <section aria-label="Chat with your agent" className="relative flex h-[36rem] flex-col overflow-hidden rounded-2xl border border-line bg-card">
      <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3">
        <p className="flex items-center gap-2 font-semibold">
          <Robot size={18} weight="bold" aria-hidden className="text-ledger" /> Ask your agent
        </p>
        {lines.length > 1 && (
          <button
            onClick={async () => {
              await clearChatAction();
              setLines([greeting]);
              setDone({});
            }}
            className="text-xs font-semibold text-muted hover:text-ink"
          >
            New chat
          </button>
        )}
        {privateModel && (
          <p className="flex items-center gap-1 text-xs text-muted" title={privateModel}>
            <ShieldCheck size={14} weight="bold" aria-hidden className="text-ledger" /> Private: runs in a sealed computer
          </p>
        )}
      </div>
      <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4" aria-live="polite">
        {lines.map((l, i) => (
          <div key={i} className={l.role === "user" ? "flex justify-end" : ""}>
            <div className={`max-w-[85%] whitespace-pre-line rounded-2xl px-3.5 py-2.5 text-sm ${l.role === "user" ? "bg-ledger text-white" : "bg-paper-2"}`}>{l.content}</div>
            {l.cards?.map((c) => <CardView key={c.token} c={c} />)}
          </div>
        ))}
        {busy && <p className="text-sm text-muted">Thinking…</p>}
        <div ref={end} />
      </div>
      <div className="border-t border-line px-4 py-3">
        {waiting.length > 0 && (
          <div className="mb-2 space-y-2" aria-label="Waiting for you">
            <p className="text-xs font-semibold text-muted">Waiting for you</p>
            {waiting.slice(0, 3).map((c) => (
              <CardView key={`pin-${c.token}`} c={c} compact />
            ))}
            {waiting.length > 3 && <p className="text-xs text-muted">+{waiting.length - 3} more above</p>}
          </div>
        )}
        <div className="mb-2 flex flex-wrap gap-1.5">
          {quickQuestions.map((q) => (
            <button key={q} onClick={() => ask(q)} disabled={busy} className="rounded-full border border-line px-2.5 py-1 text-xs text-muted hover:border-ink/40 hover:text-ink disabled:opacity-50">
              {q}
            </button>
          ))}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void ask(text);
          }}
          className="flex gap-2"
        >
          <label className="sr-only" htmlFor="agent-chat-input">
            Message your agent
          </label>
          <input
            id="agent-chat-input"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="e.g. Pay Bisi a $20 bonus"
            className="min-w-0 flex-1 rounded-xl border border-line bg-card px-3 py-2 text-sm"
          />
          <button type="submit" disabled={busy || !text.trim()} aria-label="Send" className="rounded-xl bg-ledger px-3 text-white hover:bg-indigo disabled:opacity-50">
            <PaperPlaneRight size={18} weight="bold" aria-hidden />
          </button>
        </form>
      </div>
      {adding && addingCard && (
        <AddPersonSheet
          name={adding}
          token={addingCard.token}
          fields={personFields}
          onClose={() => setAdding(null)}
          onDone={() => {
            const n = adding;
            setAdding(null);
            const last = [...lines].reverse().find((l) => l.role === "user");
            if (last) void ask(last.content);
            else void ask(`Pay ${n}`);
          }}
        />
      )}
    </section>
  );
}
