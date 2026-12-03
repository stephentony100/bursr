"use client";

import { PaperPlaneRight, Robot, ShieldCheck } from "@phosphor-icons/react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { chatAction, clearChatAction, confirmCardAction, paymentStatusAction, retryPaymentAction } from "@/app/actions";
import { AddPersonSheet } from "@/components/add-person-sheet";
import { nextPollDelayMs } from "@/lib/agent/poll-schedule";
import { isCardExpired, trayCards } from "@/lib/chat-cards";
import type { SavedLine } from "@/lib/chat-log";
import type { ActionCard, ChatTurn } from "@/lib/agent/chat";

// The chat with Bursr's agent. Answers come from the agent's tools; any
// action comes back as a card the owner confirms.

type Line = ChatTurn & { cards?: ActionCard[]; at?: string };

/** A card's live line, once its payment started: Sending… → Paid ✓ (with a receipt link), Didn't go through (with Try again), or still going after a while. */
type LiveStatus = { status: "sending" | "paid" | "failed" | "waiting" | "stalled"; text: string; receipt: string | null; itemId?: string };

/** Confirming a card: the message to show, and whether it's a real success (green) or not (red). */
type Done = { message: string; ok: boolean };

export function AgentChat({
  businessName,
  quickQuestions,
  privateModel,
  history = [],
  waiting = null,
  personFields,
}: {
  businessName: string;
  quickQuestions: string[];
  privateModel: string | null;
  /** The saved conversation (lib/chat-log.ts), oldest first. */
  history?: SavedLine[];
  /** Everything waiting for the owner's OK, server-rendered: approvals, naira payouts, money short for payday. Shown first in the pinned tray. */
  waiting?: React.ReactNode;
  /** The People form's own fields (server components), for the add-person sheet over the chat. */
  personFields: React.ReactNode;
}) {
  const router = useRouter();
  const greeting: Line = { role: "assistant", content: `Hi, I'm the agent that pays ${businessName}'s people. Ask me what I've paid, what's coming up, or tell me to pay someone.` };
  const [lines, setLines] = useState<Line[]>([greeting, ...history]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  // Saved history only ever records confirmed (successful) cards.
  const [done, setDone] = useState<Record<string, Done>>(() =>
    Object.fromEntries(Object.entries(Object.assign({}, ...history.map((h) => h.done ?? {}))).map(([token, message]) => [token, { message: message as string, ok: true }])),
  );
  const [adding, setAdding] = useState<{ name: string; token: string } | null>(null);
  const [live, setLive] = useState<Record<string, LiveStatus>>({});
  // The clock cards expire by: ticks every 20 seconds, so an expired card leaves the tray while the page is open.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 20_000);
    return () => clearInterval(t);
  }, []);
  const end = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  useEffect(() => {
    // Braces matter: newer browsers return a Promise from scrollIntoView, which must not be the effect's return value.
    end.current?.scrollIntoView({ block: "nearest" });
  }, [lines, busy]);

  // Stop polling the moment this chat leaves the page.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      Object.values(timers.current).forEach(clearTimeout);
      timers.current = {};
    };
  }, []);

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

  /** Checks a payment's status, on a 4s-then-30s backoff, for up to 30 minutes, until this chat unmounts. */
  function follow(cardToken: string, itemId: string) {
    clearTimeout(timers.current[cardToken]);
    const start = Date.now();
    const tick = async () => {
      if (!alive.current) return;
      const s = await paymentStatusAction(itemId);
      if (!alive.current) return;
      setLive((l) => ({ ...l, [cardToken]: { ...s, itemId } }));
      if (s.status !== "sending" && s.status !== "waiting") return;
      const delay = nextPollDelayMs(Date.now() - start);
      if (delay === null) {
        setLive((l) => ({ ...l, [cardToken]: { status: "stalled", text: "Still on its way. You'll see it on Payments.", receipt: null, itemId } }));
        return;
      }
      timers.current[cardToken] = setTimeout(tick, delay);
    };
    void tick();
  }

  /** "Try again" on a payment that didn't go through. */
  async function retry(cardToken: string, itemId: string) {
    setLive((l) => ({ ...l, [cardToken]: { status: "sending", text: "Sending…", receipt: null, itemId } }));
    const fd = new FormData();
    fd.set("itemId", itemId);
    const r = await retryPaymentAction(null, fd);
    if (!r?.ok) {
      setLive((l) => ({ ...l, [cardToken]: { status: "failed", text: r?.message ?? "Didn't go through.", receipt: null, itemId } }));
      return;
    }
    follow(cardToken, itemId);
    router.refresh();
  }

  async function confirm(c: ActionCard, token: string) {
    if (c.addPerson) return setAdding({ name: c.addPerson, token: c.token });
    const sibling = token === c.token ? c.alt?.token : c.token;
    setDone((d) => ({ ...d, [c.token]: { message: "…", ok: true }, ...(c.alt ? { [c.alt.token]: { message: "…", ok: true } } : {}) }));
    const r = await confirmCardAction(token, sibling);
    const outcome: Done = { message: r?.message ?? "Something went wrong.", ok: r?.ok ?? false };
    setDone((d) => ({ ...d, [c.token]: outcome, ...(c.alt ? { [c.alt.token]: outcome } : {}) }));
    if (r?.ok && r.itemId) follow(c.token, r.itemId);
    router.refresh();
  }

  function CardView({ c, lineAt, compact = false }: { c: ActionCard; lineAt?: string; compact?: boolean }) {
    const status = live[c.token];
    const finished = done[c.token];
    const expired = !finished && isCardExpired(c, lineAt, now);
    const tone = !finished ? "" : status ? (status.status === "paid" ? "text-ok" : status.status === "failed" ? "text-refuse" : "text-muted") : finished.ok ? "text-ok" : "text-refuse";
    return (
      <div className={`rounded-2xl border border-ledger/40 bg-ledger-soft/60 p-3.5 text-sm ${compact ? "" : "mt-2 max-w-[85%]"}`}>
        <p className="font-semibold">{c.title}</p>
        <p className="text-muted">{c.detail}</p>
        {finished ? (
          <div className="mt-2">
            <p role="status" className={`font-medium ${tone}`}>
              {status?.text ?? finished.message}
            </p>
            {status?.receipt && (
              <a href={status.receipt} target="_blank" rel="noreferrer" className="text-sm font-semibold text-ledger underline">
                Receipt
              </a>
            )}
            {status?.status === "failed" && status.itemId && (
              <button onClick={() => retry(c.token, status.itemId!)} className="mt-2 rounded-xl border border-line bg-card px-3 py-1.5 font-semibold text-ink hover:border-ink/40">
                Try again
              </button>
            )}
          </div>
        ) : expired ? (
          <p role="status" className="mt-2 font-medium text-muted">
            Expired. Ask again.
          </p>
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

  const waitingCards = trayCards(lines, done, now);
  // The card the sheet is open for may get superseded (a new chat turn, a refresh); if it's
  // gone (or already marked done), close the sheet instead of leaving it open over nothing.
  // Resolving straight to null during render, not in an effect: it settles in one step.
  const addingCard = adding ? lines.flatMap((l) => l.cards ?? []).find((c) => c.token === adding.token) : undefined;
  if (adding && (!addingCard || done[adding.token])) setAdding(null);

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
            {l.cards?.map((c) => <CardView key={c.token} c={c} lineAt={l.at} />)}
          </div>
        ))}
        {busy && <p className="text-sm text-muted">Thinking…</p>}
        <div ref={end} />
      </div>
      <div className="border-t border-line px-4 py-3">
        {(waiting !== null || waitingCards.length > 0) && (
          <div className="mb-2 max-h-64 space-y-2 overflow-y-auto" aria-label="Waiting for you">
            <p className="text-xs font-semibold text-muted">Waiting for you</p>
            {waiting}
            {waitingCards.slice(0, 3).map(({ card: c, lineAt }) => (
              <CardView key={`pin-${c.token}`} c={c} lineAt={lineAt} compact />
            ))}
            {waitingCards.length > 3 && <p className="text-xs text-muted">+{waitingCards.length - 3} more above</p>}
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
          name={adding.name}
          token={adding.token}
          fields={personFields}
          onClose={() => setAdding(null)}
          onDone={(outcome) => {
            const a = adding;
            setDone((d) => ({ ...d, [a.token]: { message: `${a.name} is on your People list.`, ok: true } }));
            setAdding(null);
            // Saved, but the wallet didn't confirm them yet: say so here; they can't be paid until it does.
            if (outcome.note) return setLines((l) => [...l, { role: "assistant", content: outcome.note! }]);
            const last = [...lines].reverse().find((l) => l.role === "user");
            if (last) void ask(last.content);
            else void ask(`Pay ${a.name}`);
          }}
        />
      )}
    </section>
  );
}
