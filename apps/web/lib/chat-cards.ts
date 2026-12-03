// When a chat card stops working, and which cards still wait for the owner.
// Pure, with no server imports: the chat screen uses it as well as the server.

/** A card (its signed token) works for 15 minutes. */
export const CARD_TTL_MS = 15 * 60_000;

type Card = { token: string; expiresAt?: string };

/**
 * True once a card can no longer be confirmed. Cards saved before cards carried
 * `expiresAt` count as expired 15 minutes after their message (`lineAt`), or at
 * once when that time isn't known.
 */
export function isCardExpired(card: Card, lineAt: string | undefined, now: number): boolean {
  const at = card.expiresAt ? Date.parse(card.expiresAt) : lineAt ? Date.parse(lineAt) + CARD_TTL_MS : NaN;
  return !(at > now);
}

/** The cards for the "Waiting for you" tray, with their message's time: neither used (`done`) nor expired, newest first. */
export function trayCards<C extends Card>(lines: { cards?: C[]; at?: string }[], done: Record<string, unknown>, now: number): { card: C; lineAt?: string }[] {
  return lines
    .flatMap((l) => (l.cards ?? []).filter((c) => !done[c.token] && !isCardExpired(c, l.at, now)).map((card) => ({ card, lineAt: l.at })))
    .reverse();
}
