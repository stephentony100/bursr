import { describe, expect, it } from "vitest";
import { suiReceipt } from "./sui-receipt";
import { explorerLink } from "./chains";

// A fake network: just enough to check the explorer link it's given, without
// touching env or the real suiNetwork().
const net = { explorer: (kind: string, id: string) => `https://suiscan.xyz/testnet/${kind}/${id}` };

const DIGEST = "A".repeat(44);
const DIGEST2 = "B".repeat(43);
const DEST_HASH = "ab".repeat(32); // a made-up destination-chain hash: not base58, and that's fine

describe("suiReceipt", () => {
  it("a direct or standing-order payment: `<digest>@<maxEpoch>`, the wallet's own transaction", () => {
    expect(suiReceipt([`${DIGEST}@11`], net)).toEqual({ kind: "paid", wallet: { digest: DIGEST, url: `https://suiscan.xyz/testnet/tx/${DIGEST}` } });
  });

  it("after settle(): `tx:<digest>` on its own names the same Sui transaction", () => {
    expect(suiReceipt([`tx:${DIGEST}`], net)).toEqual({ kind: "paid", wallet: { digest: DIGEST, url: `https://suiscan.xyz/testnet/tx/${DIGEST}` } });
  });

  it("the digest and its `tx:` echo together: still one wallet link", () => {
    expect(suiReceipt([`${DIGEST}@11`, `tx:${DIGEST}`], net)).toEqual({ kind: "paid", wallet: { digest: DIGEST, url: `https://suiscan.xyz/testnet/tx/${DIGEST}` } });
  });

  it("an owner payment: a bare digest, no `@` and no `tx:`", () => {
    expect(suiReceipt([DIGEST2], net)).toEqual({ kind: "paid", wallet: { digest: DIGEST2, url: `https://suiscan.xyz/testnet/tx/${DIGEST2}` } });
  });

  it("already paid: no transaction to link to", () => {
    expect(suiReceipt([`already-paid:${"de".repeat(16)}`], net)).toEqual({ kind: "already" });
  });

  it("already paid wins even alongside other refs (shouldn't happen, but never shows a stale link)", () => {
    expect(suiReceipt([`${DIGEST}@11`, `already-paid:${"de".repeat(16)}`], net)).toEqual({ kind: "already" });
  });

  it("cross-chain, no destination hash yet: the wallet's own payment to 1Click's deposit address", () => {
    expect(suiReceipt([`${DIGEST}@11`, "1click:0xdeposit"], net)).toEqual({ kind: "paid", wallet: { digest: DIGEST, url: `https://suiscan.xyz/testnet/tx/${DIGEST}` } });
  });

  it("cross-chain, with a destination hash: the wallet link, plus the destination chain's hash with no link", () => {
    expect(suiReceipt([`${DIGEST}@11`, "1click:0xdeposit", `tx:${DEST_HASH}`], net)).toEqual({
      kind: "paid",
      wallet: { digest: DIGEST, url: `https://suiscan.xyz/testnet/tx/${DIGEST}` },
      destination: { hash: DEST_HASH },
    });
  });

  it("cross-chain, with 1Click's explorer link (txurl:): the destination hash links to it", () => {
    expect(suiReceipt([`${DIGEST}@11`, "1click:0xdeposit", `tx:${DEST_HASH}`, "txurl:https://tronscan.org/#/transaction/abc"], net)).toEqual({
      kind: "paid",
      wallet: { digest: DIGEST, url: `https://suiscan.xyz/testnet/tx/${DIGEST}` },
      destination: { hash: DEST_HASH, url: "https://tronscan.org/#/transaction/abc" },
    });
  });

  it("never links anything but https: a javascript:, data: or http link is dropped, the hash still shown", () => {
    for (const bad of ["javascript:alert(document.cookie)", "JAVASCRIPT:alert(1)", "data:text/html,x", "http://tronscan.org/x", "not a url"]) {
      expect(suiReceipt([`${DIGEST}@11`, "1click:0xdeposit", `tx:${DEST_HASH}`, `txurl:${bad}`], net)).toEqual({
        kind: "paid",
        wallet: { digest: DIGEST, url: `https://suiscan.xyz/testnet/tx/${DIGEST}` },
        destination: { hash: DEST_HASH },
      });
    }
  });

  it("never links a host that isn't a known block explorer, even over https", () => {
    for (const bad of ["https://evil.example/tx/abc", "https://tronscan.org.evil.example/x", "https://user@tronscan.org/x", "https://tronscan.org:8443/x"]) {
      expect(suiReceipt([`${DIGEST}@11`, "1click:0xdeposit", `tx:${DEST_HASH}`, `txurl:${bad}`], net).destination).toEqual({ hash: DEST_HASH });
    }
    expect(suiReceipt([`${DIGEST}@11`, "1click:0xdeposit", `tx:${DEST_HASH}`, "txurl:https://basescan.org/tx/0xabc"], net).destination).toEqual({ hash: DEST_HASH, url: "https://basescan.org/tx/0xabc" });
  });

  it("explorerLink: https on that chain's own explorer only", () => {
    expect(explorerLink("https://tronscan.org/#/transaction/x", "tron")).toBe("https://tronscan.org/#/transaction/x");
    expect(explorerLink("https://basescan.org/tx/0x1", "tron")).toBeNull();
    expect(explorerLink("https://solscan.io/tx/abc", "sol")).toBe("https://solscan.io/tx/abc");
    expect(explorerLink("http://solscan.io/tx/abc", "sol")).toBeNull();
    expect(explorerLink("javascript:alert(1)", "sol")).toBeNull();
    expect(explorerLink("https://tronscan.org/x", "unknown-chain")).toBeNull();
  });

  it("a txurl: ref is never read as a Sui digest", () => {
    expect(suiReceipt([`txurl:https://suiscan.xyz/${DIGEST}`], net)).toEqual({ kind: "none" });
  });

  it("paid outside Bursr: no refs at all", () => {
    expect(suiReceipt([], net)).toEqual({ kind: "outside" });
  });

  it("an empty ref is ignored, not mistaken for a digest", () => {
    expect(suiReceipt([""], net)).toEqual({ kind: "none" });
  });

  it("garbage is ignored, whether alone or alongside a real digest", () => {
    expect(suiReceipt(["sim_123", "not-a-digest"], net)).toEqual({ kind: "none" });
    expect(suiReceipt(["sim_123", `${DIGEST}@11`], net)).toEqual({ kind: "paid", wallet: { digest: DIGEST, url: `https://suiscan.xyz/testnet/tx/${DIGEST}` } });
  });
});
