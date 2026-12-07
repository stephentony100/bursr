import { describe, expect, it } from "vitest";
import { paydayRunWords } from "./payday-words";

describe("what 'Run payday now' says", () => {
  const none = { sent: 0, waiting: 0, needsOwner: 0, failed: 0 };

  it("says what was sent, then what waits or needs the owner, in whole sentences", () => {
    expect(paydayRunWords({ ...none, sent: 2, waiting: 1, needsOwner: 2 })).toBe(
      "The agent sent 2 payments. 1 payment is waiting (the agent will try again). 2 payments need your OK. See what it did below.",
    );
    expect(paydayRunWords({ ...none, sent: 1, failed: 1 })).toBe("The agent sent 1 payment. 1 payment couldn't be sent and needs you. See what it did below.");
  });

  it("nothing sent: never 'The agent 2 need your OK'", () => {
    expect(paydayRunWords({ ...none, needsOwner: 2 })).toBe("The agent didn't send anything this time. 2 payments need your OK. See what it did below.");
  });

  it("nothing due", () => {
    expect(paydayRunWords(none)).toBe("Nothing is due yet. The agent will pay each payment on its day.");
  });
});
