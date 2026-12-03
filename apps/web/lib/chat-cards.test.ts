import { describe, expect, it } from "vitest";
import { CARD_TTL_MS, isCardExpired, trayCards } from "./chat-cards";

// Which chat cards still wait for the owner: not used, not expired.

const NOW = Date.parse("2026-12-04T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const card = (token: string, expiresAt?: string) => ({ token, title: token, detail: "", confirm: "Yes", ...(expiresAt ? { expiresAt } : {}) });

describe("chat cards", () => {
  it("a card lasts 15 minutes", () => {
    expect(CARD_TTL_MS).toBe(15 * 60_000);
  });

  it("expires at its own time", () => {
    expect(isCardExpired(card("a", iso(NOW + 1000)), undefined, NOW)).toBe(false);
    expect(isCardExpired(card("a", iso(NOW)), undefined, NOW)).toBe(true);
    expect(isCardExpired(card("a", iso(NOW - 1000)), undefined, NOW)).toBe(true);
  });

  it("an old saved card without an expiry counts as expired 15 minutes after its message, or at once if the time is unknown", () => {
    expect(isCardExpired(card("a"), iso(NOW - 14 * 60_000), NOW)).toBe(false);
    expect(isCardExpired(card("a"), iso(NOW - 16 * 60_000), NOW)).toBe(true);
    expect(isCardExpired(card("a"), undefined, NOW)).toBe(true);
  });

  it("the tray shows cards neither used nor expired, newest first", () => {
    const lines = [
      { cards: [card("old", iso(NOW - 1))] },
      { cards: [card("used", iso(NOW + 60_000)), card("first", iso(NOW + 60_000))] },
      { at: iso(NOW - 60_000), cards: [card("legacy")] },
      { cards: [card("second", iso(NOW + 120_000))] },
      {},
    ];
    const tray = trayCards(lines, { used: true }, NOW);
    expect(tray.map((x) => x.card.token)).toEqual(["second", "legacy", "first"]);
    expect(tray[1].lineAt).toBe(iso(NOW - 60_000)); // so the pinned copy expires on the same clock
  });
});
