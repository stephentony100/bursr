import { describe, expect, it } from "vitest";
import { waitingForConfirmWords } from "./view";

// The agent's "waiting" line for a person the owner hasn't confirmed yet: it names the button on the bar.

describe("waiting for the owner to confirm someone", () => {
  it("NEAR and Stellar: the wallet's button", () => {
    expect(waitingForConfirmWords("Ada", false)).toBe('Waiting for your wallet to confirm Ada. Use "Confirm with my wallet" at the top of the page, and the agent pays straight after.');
  });

  it("Sui: the passkey's button", () => {
    expect(waitingForConfirmWords("Ada", true)).toBe('Waiting for your passkey to confirm Ada. Use "Confirm with my passkey" at the top of the page, and the agent pays straight after.');
  });
});
