import { describe, expect, it } from "vitest";
import { suiKitNetwork } from "./edition";

describe("suiKitNetwork", () => {
  it("keeps the NEAR and Stellar editions' Sui wallet on mainnet, whatever SUI_NETWORK says", () => {
    expect(suiKitNetwork("near", "testnet")).toBe("mainnet");
    expect(suiKitNetwork("near", undefined)).toBe("mainnet");
    expect(suiKitNetwork(undefined, "testnet")).toBe("mainnet");
    expect(suiKitNetwork("stellar", "testnet")).toBe("mainnet");
  });

  it("puts the Sui edition's wallet on its configured network, testnet unless mainnet", () => {
    expect(suiKitNetwork("sui", "testnet")).toBe("testnet");
    expect(suiKitNetwork("sui", undefined)).toBe("testnet");
    expect(suiKitNetwork("sui", "devnet")).toBe("testnet");
    expect(suiKitNetwork("sui", "mainnet")).toBe("mainnet");
  });
});
