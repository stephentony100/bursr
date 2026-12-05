import { describe, expect, it } from "vitest";
import testnetDeploy from "../../../contracts/bursr-sui-vault/testnet.json";
import { isSuiEdition, suiNetwork, suiUsdcToken } from "./sui-network";

function withEnv(vars: Record<string, string | undefined>, run: () => void) {
  const keep = { ...process.env };
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    run();
  } finally {
    process.env = keep;
  }
}

describe("sui network", () => {
  it("defaults to testnet, with the testnet package id and its gRPC/GraphQL URLs", () => {
    withEnv({ SUI_NETWORK: undefined, SUI_GRPC_URL: undefined, SUI_VAULT_PACKAGE_ID: undefined }, () => {
      const net = suiNetwork();
      expect(net.network).toBe("testnet");
      expect(net.grpcUrl).toBe("https://fullnode.testnet.sui.io:443");
      expect(net.graphqlUrl).toBe("https://graphql.testnet.sui.io/graphql");
      expect(net.packageId).toBe(testnetDeploy.packageId);
    });
  });

  it("uses Circle's USDC type on testnet", () => {
    withEnv({ SUI_NETWORK: "testnet" }, () => {
      expect(suiNetwork().usdcType).toBe("0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC");
    });
  });

  it("builds suiscan.xyz explorer links per network", () => {
    withEnv({ SUI_NETWORK: "testnet" }, () => {
      const net = suiNetwork();
      expect(net.explorer("object", "0xabc")).toBe("https://suiscan.xyz/testnet/object/0xabc");
      expect(net.explorer("tx", "0xdef")).toBe("https://suiscan.xyz/testnet/tx/0xdef");
      expect(net.explorer("account", "0x123")).toBe("https://suiscan.xyz/testnet/account/0x123");
    });
  });

  it("an explicit SUI_VAULT_PACKAGE_ID overrides testnet.json", () => {
    withEnv({ SUI_NETWORK: "testnet", SUI_VAULT_PACKAGE_ID: "0xoverride" }, () => {
      expect(suiNetwork().packageId).toBe("0xoverride");
    });
  });

  it("the original package id (the one vault types are named after) is the package id unless overridden", () => {
    withEnv({ SUI_NETWORK: "testnet", SUI_VAULT_PACKAGE_ID: undefined, SUI_VAULT_ORIGINAL_PACKAGE_ID: undefined }, () => {
      // testnet.json records it; today it is the same as the package id (no upgrade yet).
      expect(testnetDeploy.originalPackageId).toBe(testnetDeploy.packageId);
      expect(suiNetwork().originalPackageId).toBe(testnetDeploy.originalPackageId);
    });
    withEnv({ SUI_NETWORK: "testnet", SUI_VAULT_PACKAGE_ID: "0xupgraded", SUI_VAULT_ORIGINAL_PACKAGE_ID: undefined }, () => {
      expect(suiNetwork().originalPackageId).toBe("0xupgraded");
    });
    withEnv({ SUI_NETWORK: "testnet", SUI_VAULT_PACKAGE_ID: "0xupgraded", SUI_VAULT_ORIGINAL_PACKAGE_ID: "0xfirst" }, () => {
      expect(suiNetwork().packageId).toBe("0xupgraded");
      expect(suiNetwork().originalPackageId).toBe("0xfirst");
    });
  });

  it("refuses mainnet for now, even with a package id (real money needs the human's OK)", () => {
    withEnv({ SUI_NETWORK: "mainnet", SUI_VAULT_PACKAGE_ID: undefined }, () => {
      expect(() => suiNetwork()).toThrow("The Sui edition runs on testnet only for now.");
    });
    withEnv({ SUI_NETWORK: "mainnet", SUI_VAULT_PACKAGE_ID: "0xdeadbeef" }, () => {
      expect(() => suiNetwork()).toThrow("The Sui edition runs on testnet only for now.");
      expect(() => suiUsdcToken()).toThrow("The Sui edition runs on testnet only for now.");
    });
  });

  it("suiUsdcToken is native testnet USDC, as a PayoutToken", () => {
    withEnv({ SUI_NETWORK: "testnet" }, () => {
      expect(suiUsdcToken()).toEqual({
        assetId: "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC",
        symbol: "USDC",
        chain: "sui",
        decimals: 6,
      });
    });
  });

  it("isSuiEdition is true only when live and on the sui chain", () => {
    withEnv({ BURSAR_MODE: "live", BURSR_CHAIN: "sui" }, () => {
      expect(isSuiEdition()).toBe(true);
    });
    withEnv({ BURSAR_MODE: "dry-run", BURSR_CHAIN: "sui" }, () => {
      expect(isSuiEdition()).toBe(false);
    });
    withEnv({ BURSAR_MODE: "live", BURSR_CHAIN: "stellar" }, () => {
      expect(isSuiEdition()).toBe(false);
    });
  });

  it("the live Sui edition refuses mainnet; other editions don't care about SUI_NETWORK", () => {
    withEnv({ BURSAR_MODE: "live", BURSR_CHAIN: "sui", SUI_NETWORK: "mainnet" }, () => {
      expect(() => isSuiEdition()).toThrow("The Sui edition runs on testnet only for now.");
    });
    withEnv({ BURSAR_MODE: "live", BURSR_CHAIN: "near", SUI_NETWORK: "mainnet" }, () => {
      expect(isSuiEdition()).toBe(false);
    });
    withEnv({ BURSAR_MODE: "dry-run", BURSR_CHAIN: "sui", SUI_NETWORK: "mainnet" }, () => {
      expect(isSuiEdition()).toBe(false);
    });
  });
});
