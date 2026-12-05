import { describe, expect, it } from "vitest";
import { checkSuiDeposit, checkSuiWithdraw, parseDollars, suiDepositFailure, suiDepositRoom, suiDollars, suiWalletErrorWords } from "./sui-money";

// Sui edition, wallet page: the amount checks that run in the browser before
// a Sui wallet or the passkey is asked to sign. USDC on Sui has 6 decimals.

const usd = (n: number) => BigInt(n) * 1_000_000n;
const CAP = usd(500);

describe("parseDollars", () => {
  it("reads whole dollars and cents as 6-decimal integers", () => {
    expect(parseDollars("25", 6)).toEqual({ ok: true, amount: 25_000_000n });
    expect(parseDollars("12.50", 6)).toEqual({ ok: true, amount: 12_500_000n });
    expect(parseDollars(" $0.000001 ", 6)).toEqual({ ok: true, amount: 1n });
    expect(parseDollars(".5", 6)).toEqual({ ok: true, amount: 500_000n });
    expect(parseDollars("12.", 6)).toEqual({ ok: true, amount: 12_000_000n });
  });

  it("refuses an empty amount", () => {
    expect(parseDollars("", 6)).toEqual({ ok: false, reason: "Enter an amount, like 25." });
    expect(parseDollars("   ", 6).ok).toBe(false);
  });

  it("refuses zero and negative amounts", () => {
    expect(parseDollars("0", 6)).toEqual({ ok: false, reason: "Enter an amount more than zero." });
    expect(parseDollars("0.000", 6)).toEqual({ ok: false, reason: "Enter an amount more than zero." });
    expect(parseDollars("-5", 6)).toEqual({ ok: false, reason: "Enter an amount more than zero." });
  });

  it("refuses more digits after the point than USDC has", () => {
    expect(parseDollars("1.0000001", 6)).toEqual({ ok: false, reason: "Use at most 6 digits after the point, like 12.50." });
  });

  it("refuses anything that isn't a plain amount", () => {
    for (const text of ["abc", "1,000", "1e3", "12.5.0", "$", ".", "$.", "Infinity", "0x10"]) {
      expect(parseDollars(text, 6)).toEqual({ ok: false, reason: "Enter an amount in dollars, like 25 or 12.50." });
    }
  });
});

describe("suiDepositRoom", () => {
  it("is what's left under the cap, never below zero", () => {
    expect(suiDepositRoom(usd(120), CAP)).toBe(usd(380));
    expect(suiDepositRoom(CAP, CAP)).toBe(0n);
    // Money sent to the address can take it above the cap.
    expect(suiDepositRoom(usd(600), CAP)).toBe(0n);
  });
});

describe("checkSuiDeposit", () => {
  it("allows an amount under the room left", () => {
    expect(checkSuiDeposit({ amount: usd(50), vaultBalance: usd(100), maxBalance: CAP })).toEqual({ ok: true });
  });

  it("allows exactly the room left (the vault's check is <=)", () => {
    expect(checkSuiDeposit({ amount: usd(400), vaultBalance: usd(100), maxBalance: CAP })).toEqual({ ok: true });
    expect(checkSuiDeposit({ amount: CAP, vaultBalance: 0n, maxBalance: CAP })).toEqual({ ok: true });
  });

  it("refuses one unit over the room left, saying how much fits", () => {
    expect(checkSuiDeposit({ amount: usd(400) + 1n, vaultBalance: usd(100), maxBalance: CAP })).toEqual({
      ok: false,
      reason: "Your Bursr wallet holds up to $500. You can add up to $400 now.",
    });
    expect(checkSuiDeposit({ amount: usd(10), vaultBalance: 495_500_000n, maxBalance: CAP })).toEqual({
      ok: false,
      reason: "Your Bursr wallet holds up to $500. You can add up to $4.50 now.",
    });
  });

  it("points to the address when the wallet is already full", () => {
    const r = checkSuiDeposit({ amount: 1n, vaultBalance: CAP, maxBalance: CAP });
    expect(r).toEqual({ ok: false, reason: "Your Bursr wallet holds up to $500 and is full. To add more, send USDC to its address below." });
    expect(checkSuiDeposit({ amount: 1n, vaultBalance: usd(700), maxBalance: CAP }).ok).toBe(false);
  });

  it("refuses zero and negative amounts", () => {
    expect(checkSuiDeposit({ amount: 0n, vaultBalance: 0n, maxBalance: CAP })).toEqual({ ok: false, reason: "Enter an amount more than zero." });
    expect(checkSuiDeposit({ amount: -1n, vaultBalance: 0n, maxBalance: CAP })).toEqual({ ok: false, reason: "Enter an amount more than zero." });
  });

  it("refuses more than the Sui wallet holds, when that's known", () => {
    expect(checkSuiDeposit({ amount: usd(30), vaultBalance: 0n, maxBalance: CAP, walletBalance: 12_340_000n })).toEqual({
      ok: false,
      reason: "Your Sui wallet holds $12.34, less than that. Add less, or get more USDC into your Sui wallet first.",
    });
    expect(checkSuiDeposit({ amount: usd(30), vaultBalance: 0n, maxBalance: CAP, walletBalance: usd(30) })).toEqual({ ok: true });
    // Unknown wallet balance: the wallet itself refuses if it's short.
    expect(checkSuiDeposit({ amount: usd(30), vaultBalance: 0n, maxBalance: CAP, walletBalance: null })).toEqual({ ok: true });
  });

  it("checks the cap before the Sui wallet's balance", () => {
    const r = checkSuiDeposit({ amount: usd(600), vaultBalance: 0n, maxBalance: CAP, walletBalance: usd(1) });
    expect(r).toEqual({ ok: false, reason: "Your Bursr wallet holds up to $500. You can add up to $500 now." });
  });

  it("follows another cap and other decimals when given", () => {
    expect(checkSuiDeposit({ amount: 2_500n, vaultBalance: 0n, maxBalance: 2_000n, decimals: 3 })).toEqual({
      ok: false,
      reason: "Your Bursr wallet holds up to $2. You can add up to $2 now.",
    });
  });
});

describe("checkSuiWithdraw", () => {
  it("allows up to the whole balance", () => {
    expect(checkSuiWithdraw({ amount: usd(10), vaultBalance: usd(25) })).toEqual({ ok: true });
    expect(checkSuiWithdraw({ amount: usd(25), vaultBalance: usd(25) })).toEqual({ ok: true });
  });

  it("refuses more than the balance", () => {
    expect(checkSuiWithdraw({ amount: usd(25) + 1n, vaultBalance: usd(25) })).toEqual({ ok: false, reason: "Your Bursr wallet holds $25. Take out up to that." });
  });

  it("refuses zero, negative, and an empty wallet", () => {
    expect(checkSuiWithdraw({ amount: 0n, vaultBalance: usd(25) })).toEqual({ ok: false, reason: "Enter an amount more than zero." });
    expect(checkSuiWithdraw({ amount: -5n, vaultBalance: usd(25) })).toEqual({ ok: false, reason: "Enter an amount more than zero." });
    expect(checkSuiWithdraw({ amount: 1n, vaultBalance: 0n })).toEqual({ ok: false, reason: "Your Bursr wallet is empty, so there's nothing to take out." });
  });
});

describe("suiDepositFailure", () => {
  it("explains the vault's own refusals", () => {
    const abort = (code: string) => ({ $kind: "MoveAbort", message: "", MoveAbort: { abortCode: code, location: { module: "vault" } } });
    expect(suiDepositFailure(abort("11"))).toBe("That would take your Bursr wallet over the most it holds, so nothing moved. Add less.");
    expect(suiDepositFailure(abort("4"))).toBe("Enter an amount more than zero.");
    expect(suiDepositFailure(abort("19"))).toBe("Your Bursr wallet needs an update before it can take money this way, so nothing moved. Send USDC to its address instead.");
  });

  it("gives plain words for anything else, never the network's own message", () => {
    const generic = "Adding the money didn't go through on Sui, so nothing moved. Please try again.";
    expect(suiDepositFailure({ $kind: "MoveAbort", message: "x", MoveAbort: { abortCode: "11", location: { module: "coin" } } })).toBe(generic);
    expect(suiDepositFailure({ $kind: "InsufficientGas", message: "InsufficientGas" })).toBe(generic);
    expect(suiDepositFailure(null)).toBe(generic);
  });
});

describe("suiWalletErrorWords", () => {
  it("says plainly when the Sui wallet is on another network", () => {
    const words = "Your Sui wallet is on a different network. Switch it to Testnet in its settings, then try again.";
    expect(suiWalletErrorWords(new Error('The account 0xabc does not support the chain "sui:testnet".'), "testnet")).toBe(words);
    expect(suiWalletErrorWords(new Error("Network mismatch"), "testnet")).toBe(words);
    expect(suiWalletErrorWords(new Error("wrong network"), "mainnet")).toBe("Your Sui wallet is on a different network. Switch it to Mainnet in its settings, then try again.");
  });

  it("explains a wallet that shared no account on this network", () => {
    expect(suiWalletErrorWords(new Error("No accounts were authorized."), "testnet")).toBe(
      "Your Sui wallet didn't share an account on Testnet. Open it, switch it to Testnet, unlock it, and try again.",
    );
  });

  it("explains a closed or rejected wallet prompt", () => {
    const words = "You closed your Sui wallet before approving, so nothing moved. Try again when you're ready.";
    expect(suiWalletErrorWords(new Error("User rejected the request"), "testnet")).toBe(words);
    expect(suiWalletErrorWords("Request cancelled", "testnet")).toBe(words);
  });

  it("leaves anything else to the usual plain-words translation", () => {
    expect(suiWalletErrorWords(new Error("Something odd"), "testnet")).toBeNull();
    expect(suiWalletErrorWords(undefined, "testnet")).toBeNull();
  });
});

describe("suiDollars", () => {
  it("shows dollars rounded down to the cent, without .00 for whole amounts", () => {
    expect(suiDollars(500_000_000n, 6)).toBe("$500");
    expect(suiDollars(1_234_500_000n, 6)).toBe("$1,234.50");
    expect(suiDollars(4_499_999n, 6)).toBe("$4.49");
    expect(suiDollars(1n, 6)).toBe("$0");
  });
});
