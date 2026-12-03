import { describe, expect, it } from "vitest";
import { nextPollDelayMs } from "./poll-schedule";

describe("nextPollDelayMs", () => {
  it("polls every 4s right away", () => {
    expect(nextPollDelayMs(0)).toBe(4_000);
    expect(nextPollDelayMs(90_000)).toBe(4_000);
  });

  it("switches to every 30s after two minutes", () => {
    expect(nextPollDelayMs(2 * 60_000)).toBe(30_000);
    expect(nextPollDelayMs(25 * 60_000)).toBe(30_000);
  });

  it("gives up after thirty minutes", () => {
    expect(nextPollDelayMs(30 * 60_000)).toBeNull();
    expect(nextPollDelayMs(60 * 60_000)).toBeNull();
  });
});
