const TWO_MINUTES_MS = 2 * 60_000;
const THIRTY_MINUTES_MS = 30 * 60_000;
const FAST_MS = 4_000;
const SLOW_MS = 30_000;

/**
 * How long a chat card should wait before checking a payment's status again,
 * given how long it's been checking (ms since the first check). Every 4s for
 * the first two minutes, then every 30s; null once 30 minutes have passed,
 * meaning "stop asking, tell the owner it's still on its way".
 */
export function nextPollDelayMs(elapsedMs: number): number | null {
  if (elapsedMs >= THIRTY_MINUTES_MS) return null;
  return elapsedMs < TWO_MINUTES_MS ? FAST_MS : SLOW_MS;
}
