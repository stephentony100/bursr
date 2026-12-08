import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SUI_SETUP_STILL_PENDING, SUI_UNCONFIRMED, SUI_UNRECORDED } from "@/lib/sui-words";
import { SUI_APPROVE_TITLES, SUI_CHECK_EVERY_MS, SUI_CHECK_TRIES, SUI_DONE, SUI_WAITING, suiCashOutWords, suiErrorView, suiOutcome, suiSavedWords } from "./sui-outcome";
import type { SuiCashOutView } from "@/lib/sui-cash-out";

// Sui edition: what the owner sees after approving with their passkey.

describe("after a passkey approval on Sui", () => {
  it("done: says what changed, and doesn't check again", () => {
    expect(suiOutcome("vault_create", { state: "done", digest: "D", vaultId: "0x1" })).toEqual({ tone: "done", message: "Your Bursr wallet is ready.", checkAgain: false });
    expect(suiOutcome("rules_update", { state: "done", digest: "D" })).toMatchObject({ tone: "done", message: SUI_DONE.rules_update, checkAgain: false });
    expect(suiOutcome("agent_freeze", { state: "done", digest: "D" }).message).toMatch(/paused/);
    expect(suiOutcome("agent_unfreeze", { state: "done", digest: "D" }).message).toMatch(/back on/);
  });

  it("not confirmed yet: never says it failed, says we'll check again", () => {
    for (const kind of ["vault_create", "rules_update", "agent_freeze", "agent_unfreeze", "withdraw"] as const) {
      const o = suiOutcome(kind, { state: "unknown", digest: "D" });
      expect(o).toEqual({ tone: "waiting", message: "We couldn't confirm it yet. We'll check again.", checkAgain: true });
      expect(o.message).not.toMatch(/fail|nothing changed/i);
    }
    expect(SUI_WAITING).toBe("We couldn't confirm it yet. We'll check again.");
  });

  it("checks again for less time than Bursr remembers the approval (10 minutes)", () => {
    expect(SUI_CHECK_EVERY_MS * SUI_CHECK_TRIES).toBeLessThan(10 * 60 * 1000);
  });

  it("every approval card has a plain title", () => {
    expect(SUI_APPROVE_TITLES.vault_create).toBe("Create your Bursr wallet");
    expect(SUI_APPROVE_TITLES.rules_update).toBe("Confirm my changes");
  });
});

describe("Sui edition screens use plain words", () => {
  const files = ["sui-passkey-door.tsx", "sui-wallet-panel.tsx", "sui-approval-card.tsx", "sui-outcome.ts", "use-sui-approval.ts", "usdc-deposit.tsx", "pending-changes-bar.tsx"];
  it("no 'gas', 'PTB', 'object' or 'transaction' on screen", () => {
    for (const f of files) {
      // Code only: comments may explain the mechanics.
      const code = readFileSync(path.join(__dirname, f), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
      expect(code, f).not.toMatch(/\b(gas|PTB|objects?|transactions?)\b/i);
    }
  });
});

describe("Sui messages that can reach the screen use plain words", () => {
  // Sentences in Bursr's Sui modules (errors, summaries, audit words). Detail kept for the logs in `cause` is skipped.
  const sentences = (file: string) =>
    [
      ...readFileSync(path.join(__dirname, "..", "lib", file), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/cause: new Error\([^)]*\)/g, "")
        .matchAll(/"([A-Z][^"\n]* [^"\n]*)"|`([A-Z][^`]* [^`]*)`/g),
    ].map((m) => m[1] ?? m[2]);

  for (const file of ["sui.ts", "sui-owner.ts"]) {
    it(`${file}: no 'gas', 'PTB', 'object' or 'transaction'`, () => {
      const found = sentences(file);
      expect(found.length).toBeGreaterThan(5);
      expect(found.filter((t) => /\b(gas|PTB|objects?|transactions?)\b/i.test(t))).toEqual([]);
    });
  }

  it("the network's answers in plain words", () => {
    const text = sentences("sui.ts");
    expect(text).toContain("The network turned this down. Nothing changed.");
    expect(text).toContain("The network turned this down.");
    expect(text).toContain("Bursr can't approve this change.");
  });
});

describe("when an approval on Sui throws", () => {
  it("a closed or cancelled passkey prompt keeps the card, so the owner can try again", () => {
    for (const e of [
      new Error("You closed the passkey prompt before confirming, so nothing changed. Try again when you're ready."),
      Object.assign(new Error("The operation either timed out or was not allowed."), { name: "NotAllowedError" }),
    ]) {
      expect(suiErrorView(e)).toMatchObject({ tone: "error", keepCard: true });
    }
  });

  it("anything else closes the card: that approval can't work again", () => {
    expect(suiErrorView(new Error("That would go over your weekly limit."))).toEqual({ tone: "error", message: "That would go over your weekly limit.", keepCard: false });
    expect(suiErrorView(new Error("This confirmation ran out of time. Please press the button again."))).toMatchObject({ keepCard: false });
  });

  it("'it went through, but we couldn't record it' is information, not an error", () => {
    expect(suiErrorView(new Error(SUI_UNRECORDED))).toEqual({ tone: "info", message: SUI_UNRECORDED, keepCard: false });
  });
});

describe("a saved change whose passkey confirmation didn't finish (Sui)", () => {
  it("while the wallet is being set up: saved, and confirmed after", () => {
    expect(suiSavedWords(new Error(SUI_SETUP_STILL_PENDING))).toEqual({ ok: true, message: "Your Bursr wallet is still being set up. Your change is saved and will be confirmed after." });
  });

  it("sent but not confirmed: never invites a second approval", () => {
    const w = suiSavedWords(new Error(SUI_UNCONFIRMED));
    expect(w?.message).not.toMatch(/from the bar|try again/i);
    expect(w?.message).toMatch(/Don't approve it again/);
  });

  it("went through but not recorded: says so, as information", () => {
    expect(suiSavedWords(new Error(SUI_UNRECORDED))).toEqual({ ok: true, message: SUI_UNRECORDED });
  });

  it("anything else: the usual 'saved, but not confirmed yet'", () => {
    expect(suiSavedWords(new Error("You closed the passkey prompt before confirming, so nothing changed."))).toBeNull();
  });
});

describe("a cash-out to the owner's bank (Sui)", () => {
  const view = (status: string, practice = false, checking = false): SuiCashOutView => ({
    id: "o1",
    kind: "off",
    status,
    practice,
    usd: "$31.26",
    ngn: "₦50,000",
    rate: "₦1,599.50 per $1",
    bankName: "GTBank",
    accountNumber: "0123456789",
    accountName: "ADA OBI",
    reference: null,
    fee: null,
    bursrFee: "$0.15",
    setupFee: "$0.50",
    total: "$31.91",
    feeTotal: "$0.65",
    creditUsed: null,
    confirmBy: "2026-12-09T10:08:00.000Z",
    checking,
    expiresAt: "2026-12-09T10:09:00.000Z",
    txHash: null,
  });

  it("the approval card and its result say what it is", () => {
    expect(SUI_APPROVE_TITLES.cash_out).toBe("Cash out to my bank");
    expect(suiOutcome("cash_out", { state: "done", digest: "D" }).message).toBe("Sent from your Bursr wallet. The naira is on its way to your bank.");
    expect(suiOutcome("cash_out", { state: "unknown", digest: "D" })).toMatchObject({ tone: "waiting", checkAgain: true });
  });

  it("each step after the approval in plain words; before it, the confirm screen (null)", () => {
    expect(suiCashOutWords(view("quoted"))).toBeNull();
    expect(suiCashOutWords(view("approving"))).toBeNull();
    expect(suiCashOutWords(view("paying"))).toEqual({ tone: "waiting", text: "Sent. ₦50,000 is on its way to your GTBank account (ADA OBI)." });
    // Sent, but not confirmed by the network yet: not "Sent".
    expect(suiCashOutWords(view("paying", false, true))).toEqual({ tone: "waiting", text: "Checking that it went through…" });
    expect(suiCashOutWords(view("done", true))).toEqual({ tone: "ok", text: "₦50,000 reached your GTBank account (ADA OBI). (Practice: no naira moves.)" });
    expect(suiCashOutWords(view("refunded"))?.text).toBe("Your bank payout failed. The $31.26 is coming back to your Bursr wallet.");
    expect(suiCashOutWords(view("failed"))?.tone).toBe("refuse");
    expect(suiCashOutWords(view("expired"))?.text).toMatch(/ran out of time, so nothing was sent/);
  });
});
