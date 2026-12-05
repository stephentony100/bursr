import { beforeEach, describe, expect, it, vi } from "vitest";
import { approvalLock } from "./sui-approval-lock";

// Sui edition, Limits page: the bar and the wallet panel can each start an
// approval. Only one may be open, being approved or being checked at a time.

describe("one Sui approval at a time", () => {
  let lock: ReturnType<typeof approvalLock>;
  beforeEach(() => (lock = approvalLock()));

  it("the first to claim holds it; the other sees it's taken", () => {
    const bar = Symbol("bar");
    const panel = Symbol("panel");
    expect(lock.claim(bar)).toBe(true);
    expect(lock.heldByOther(panel)).toBe(true);
    expect(lock.heldByOther(bar)).toBe(false);
    expect(lock.claim(panel)).toBe(false);
    expect(lock.claim(bar)).toBe(true); // claiming again is fine
  });

  it("only the holder can let go; then the other can claim", () => {
    const bar = Symbol("bar");
    const panel = Symbol("panel");
    lock.claim(bar);
    lock.release(panel);
    expect(lock.heldByOther(panel)).toBe(true);
    lock.release(bar);
    expect(lock.heldByOther(panel)).toBe(false);
    expect(lock.claim(panel)).toBe(true);
  });

  it("tells subscribers when it changes, and stops when they leave", () => {
    const seen = vi.fn();
    const leave = lock.subscribe(seen);
    const bar = Symbol("bar");
    lock.claim(bar);
    lock.release(bar);
    expect(seen).toHaveBeenCalledTimes(2);
    leave();
    lock.claim(bar);
    expect(seen).toHaveBeenCalledTimes(2);
  });
});
