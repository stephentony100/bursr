import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import testnetDeploy from "../../../contracts/bursr-sui-vault/testnet.json";
import { readEnv } from "./env";
import {
  isChainRefusal,
  isSuiEdition,
  mainnetDeployFile,
  readMainnetDeploy,
  resetSuiNetworkCache,
  setMainnetDeployForTests,
  SUI_CHAIN_IDS,
  suiMainnetOn,
  suiNairaPractice,
  suiNetwork,
  SuiChainUnchecked,
  suiNetworkOfChain,
  suiUsdcToken,
  SuiWrongChain,
  verifySuiChain,
} from "./sui-network";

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

  it("refuses mainnet without the mainnet switch, even with a package id (real money needs the human's OK)", () => {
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

  it("the live Sui edition refuses mainnet without the switch; other editions don't care about SUI_NETWORK", () => {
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

const MAINNET_USDC = "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";
const PKG = "0x" + "ab".repeat(32);
const FIRST = "0x" + "cd".repeat(32);

async function withEnvAsync(vars: Record<string, string | undefined>, run: () => Promise<void>) {
  const keep = { ...process.env };
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await run();
  } finally {
    process.env = keep;
  }
}

describe("the mainnet switch (SUI_ALLOW_MAINNET)", () => {
  afterEach(() => resetSuiNetworkCache());

  it("is off by default: mainnet is refused with today's words, even with a package id", () => {
    for (const flag of [undefined, "0", ""]) {
      withEnv({ SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: flag, SUI_VAULT_PACKAGE_ID: PKG }, () => {
        expect(readEnv().SUI_ALLOW_MAINNET).toBe(false);
        expect(suiMainnetOn()).toBe(false);
        expect(() => suiNetwork()).toThrow("The Sui edition runs on testnet only for now.");
      });
    }
  });

  it("anything but 0 or 1 is a settings error, never read as on", () => {
    withEnv({ SUI_ALLOW_MAINNET: "true" }, () => {
      expect(() => readEnv()).toThrow(/SUI_ALLOW_MAINNET must be 0 or 1/);
    });
  });

  it("with the switch on, mainnet runs: mainnet USDC, URLs and explorer, the locked package from mainnet.json", () => {
    setMainnetDeployForTests({ packageId: PKG, originalPackageId: PKG });
    withEnv({ SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "1", SUI_VAULT_PACKAGE_ID: undefined, SUI_VAULT_ORIGINAL_PACKAGE_ID: undefined, SUI_GRPC_URL: undefined }, () => {
      expect(suiMainnetOn()).toBe(true);
      const net = suiNetwork();
      expect(net.network).toBe("mainnet");
      expect(net.grpcUrl).toBe("https://fullnode.mainnet.sui.io:443");
      expect(net.graphqlUrl).toBe("https://graphql.mainnet.sui.io/graphql");
      expect(net.packageId).toBe(PKG);
      expect(net.originalPackageId).toBe(PKG);
      expect(net.usdcType).toBe(MAINNET_USDC);
      expect(net.explorer("tx", "D")).toBe("https://suiscan.xyz/mainnet/tx/D");
      expect(suiUsdcToken().assetId).toBe(MAINNET_USDC);
    });
  });

  it("the switch never moves testnet: testnet stays testnet with it on", () => {
    withEnv({ SUI_NETWORK: "testnet", SUI_ALLOW_MAINNET: "1", SUI_VAULT_PACKAGE_ID: undefined }, () => {
      expect(suiMainnetOn()).toBe(false);
      expect(suiNetwork().network).toBe("testnet");
      expect(suiNetwork().packageId).toBe(testnetDeploy.packageId);
    });
  });

  it("mainnet with the switch but no locked mainnet.json is refused, even with SUI_VAULT_PACKAGE_ID", () => {
    setMainnetDeployForTests(null);
    for (const pkg of [undefined, PKG]) {
      withEnv({ SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "1", SUI_VAULT_PACKAGE_ID: pkg }, () => {
        expect(() => suiNetwork()).toThrow(/no locked mainnet vault package yet/);
      });
    }
  });

  it("SUI_VAULT_PACKAGE_ID can't move mainnet off the locked package: it may only repeat mainnet.json's ids", () => {
    setMainnetDeployForTests({ packageId: PKG, originalPackageId: FIRST });
    withEnv({ SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "1", SUI_VAULT_PACKAGE_ID: undefined, SUI_VAULT_ORIGINAL_PACKAGE_ID: undefined }, () => {
      expect(suiNetwork()).toMatchObject({ packageId: PKG, originalPackageId: FIRST });
    });
    withEnv({ SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "1", SUI_VAULT_PACKAGE_ID: PKG.toUpperCase().replace("0X", "0x"), SUI_VAULT_ORIGINAL_PACKAGE_ID: FIRST }, () => {
      expect(suiNetwork().packageId).toBe(PKG);
    });
    const unlocked = "0x" + "ee".repeat(32);
    withEnv({ SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "1", SUI_VAULT_PACKAGE_ID: unlocked, SUI_VAULT_ORIGINAL_PACKAGE_ID: undefined }, () => {
      expect(() => suiNetwork()).toThrow(/SUI_VAULT_PACKAGE_ID isn't the locked mainnet package/);
    });
    withEnv({ SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "1", SUI_VAULT_PACKAGE_ID: undefined, SUI_VAULT_ORIGINAL_PACKAGE_ID: unlocked }, () => {
      expect(() => suiNetwork()).toThrow(/SUI_VAULT_ORIGINAL_PACKAGE_ID isn't the locked mainnet package/);
    });
    // Testnet is unchanged: SUI_VAULT_PACKAGE_ID still overrides testnet.json there.
    withEnv({ SUI_NETWORK: "testnet", SUI_VAULT_PACKAGE_ID: unlocked }, () => {
      expect(suiNetwork().packageId).toBe(unlocked);
    });
  });

  it("isSuiEdition: the live Sui edition on mainnet throws without the switch and is on with it", () => {
    setMainnetDeployForTests({ packageId: PKG, originalPackageId: PKG });
    withEnv({ BURSAR_MODE: "live", BURSR_CHAIN: "sui", SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: undefined }, () => {
      expect(() => isSuiEdition()).toThrow("The Sui edition runs on testnet only for now.");
    });
    withEnv({ BURSAR_MODE: "live", BURSR_CHAIN: "sui", SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "1" }, () => {
      expect(isSuiEdition()).toBe(true);
    });
  });

  it("naira practice is never on mainnet, switch or not", () => {
    setMainnetDeployForTests({ packageId: PKG, originalPackageId: PKG });
    for (const flag of [undefined, "1"]) {
      withEnv({ BURSAR_MODE: "live", BURSR_CHAIN: "sui", SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: flag, LINQ_MODE: "practice", SUI_VAULT_PACKAGE_ID: PKG }, () => {
        expect(suiNairaPractice()).toBe(false);
      });
    }
    withEnv({ BURSAR_MODE: "live", BURSR_CHAIN: "sui", SUI_NETWORK: "testnet", SUI_ALLOW_MAINNET: "1", LINQ_MODE: "practice" }, () => {
      expect(suiNairaPractice()).toBe(true);
    });
  });
});

describe("mainnet.json (written by the publish script)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bursr-mainnet-json-"));
  const write = (name: string, body: unknown) => {
    const file = path.join(dir, name);
    writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
    return file;
  };
  const good = { network: "mainnet", packageId: PKG, originalPackageId: FIRST, immutable: true, makeImmutableDigest: "D", publishedAt: "2026-12-10T00:00:00.000Z", publisher: "0x" + "11".repeat(32) };

  it("reads a locked mainnet record", () => {
    expect(readMainnetDeploy(write("ok.json", good))).toEqual({ packageId: PKG, originalPackageId: FIRST });
  });

  it("refuses one that isn't locked, isn't mainnet's, has bad ids, or isn't JSON", () => {
    expect(() => readMainnetDeploy(write("open.json", { ...good, immutable: false }))).toThrow(/isn't locked yet/);
    expect(() => readMainnetDeploy(write("nolock.json", { ...good, immutable: undefined }))).toThrow(/isn't locked yet/);
    expect(() => readMainnetDeploy(write("testnet.json", { ...good, network: "testnet" }))).toThrow(/isn't a mainnet record/);
    expect(() => readMainnetDeploy(write("bad.json", { ...good, packageId: "0x12" }))).toThrow(/no valid packageId/);
    expect(() => readMainnetDeploy(write("bad2.json", { ...good, originalPackageId: 5 }))).toThrow(/no valid originalPackageId/);
    expect(() => readMainnetDeploy(write("junk.json", "{nope"))).toThrow(/can't be read as JSON/);
  });

  it("is found under contracts/bursr-sui-vault in the repo root (the folder with AGENTS.md), from the root or apps/web", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bursr-root-"));
    writeFileSync(path.join(root, "AGENTS.md"), "");
    expect(mainnetDeployFile(root)).toBeNull();
    mkdirSync(path.join(root, "contracts", "bursr-sui-vault"), { recursive: true });
    mkdirSync(path.join(root, "apps", "web"), { recursive: true });
    // apps/web has its own AGENTS.md (the Next.js one), as in the real repo: the lookup must look past it.
    writeFileSync(path.join(root, "apps", "web", "AGENTS.md"), "");
    const file = path.join(root, "contracts", "bursr-sui-vault", "mainnet.json");
    writeFileSync(file, JSON.stringify(good));
    expect(mainnetDeployFile(root)).toBe(file);
    expect(mainnetDeployFile(path.join(root, "apps", "web"))).toBe(file);
  });
});

describe("the chain check (verifySuiChain)", () => {
  afterEach(() => resetSuiNetworkCache());
  const reader = (chainIdentifier: string) => {
    const r = {
      calls: 0,
      getChainIdentifier: async () => {
        r.calls += 1;
        return { chainIdentifier };
      },
    };
    return r;
  };

  it("knows each network's genesis digest in base58, full hex and the CLI's 4-byte hex", () => {
    expect(suiNetworkOfChain(SUI_CHAIN_IDS.mainnet)).toBe("mainnet");
    expect(suiNetworkOfChain(SUI_CHAIN_IDS.testnet)).toBe("testnet");
    expect(suiNetworkOfChain("35834a8a")).toBe("mainnet");
    expect(suiNetworkOfChain("4c78adac")).toBe("testnet");
    expect(suiNetworkOfChain("0x35834a8ac17ca48fb14ac8f99c17c98747e95dd07294ae41a46b382246a4499b")).toBe("mainnet");
    expect(suiNetworkOfChain("4c78adacf2a2f5ad80f27ed7d54aa69d3a78f1ca67fdef9ecf5754f5b8bb77b0")).toBe("testnet");
    expect(suiNetworkOfChain("J5NrKxTvpnfPnMLKzinWsZeo3oHD9Nm36YoScEnZc74Y")).toBeNull();
    expect(suiNetworkOfChain("")).toBeNull();
    expect(suiNetworkOfChain("not base58 0OIl")).toBeNull();
  });

  it("passes when the node is the network's own, and asks only once per client", async () => {
    const r = reader(SUI_CHAIN_IDS.mainnet);
    await verifySuiChain(r, "mainnet");
    await verifySuiChain(r, "mainnet");
    expect(r.calls).toBe(1);
  });

  it("refuses a mismatch either way: a mainnet build on a testnet node, a testnet build on a mainnet node, an unknown chain", async () => {
    await expect(verifySuiChain(reader(SUI_CHAIN_IDS.testnet), "mainnet")).rejects.toBeInstanceOf(SuiWrongChain);
    await expect(verifySuiChain(reader(SUI_CHAIN_IDS.mainnet), "testnet")).rejects.toThrow("Bursr is connected to the wrong Sui network, so it won't send anything. Nothing was sent.");
    await expect(verifySuiChain(reader("J5NrKxTvpnfPnMLKzinWsZeo3oHD9Nm36YoScEnZc74Y"), "testnet")).rejects.toBeInstanceOf(SuiWrongChain);
  });

  it("a refusal or an unreachable node is never remembered: asked again next time", async () => {
    const r = reader(SUI_CHAIN_IDS.testnet);
    await expect(verifySuiChain(r, "mainnet")).rejects.toBeInstanceOf(SuiWrongChain);
    await expect(verifySuiChain(r, "mainnet")).rejects.toBeInstanceOf(SuiWrongChain);
    expect(r.calls).toBe(2);
    let n = 0;
    const flaky = {
      getChainIdentifier: async () => {
        n += 1;
        if (n === 1) throw new Error("down");
        return { chainIdentifier: SUI_CHAIN_IDS.testnet };
      },
    };
    await expect(verifySuiChain(flaky, "testnet")).rejects.toThrow(/couldn't check which Sui network/);
    await verifySuiChain(flaky, "testnet");
    expect(n).toBe(2);
  });

  it("from a node, only the exact full base58 id counts: a short or hex form of the right id is refused", async () => {
    for (const id of ["4c78adac", "4c78adacf2a2f5ad80f27ed7d54aa69d3a78f1ca67fdef9ecf5754f5b8bb77b0", ` ${SUI_CHAIN_IDS.testnet}`]) {
      await expect(verifySuiChain(reader(id), "testnet")).rejects.toBeInstanceOf(SuiWrongChain);
    }
  });

  it("an unreachable node is its own refusal, SuiChainUnchecked (nothing sent), never SuiWrongChain", async () => {
    const down = { getChainIdentifier: async () => Promise.reject(new Error("down")) };
    const err = await verifySuiChain(down, "testnet").catch((e) => e);
    expect(err).toBeInstanceOf(SuiChainUnchecked);
    expect(isChainRefusal(err)).toBe(true);
    expect(isChainRefusal(new SuiWrongChain("x"))).toBe(true);
    expect(isChainRefusal(new Error("other"))).toBe(false);
  });

  it("a pass for one network doesn't count for the other", async () => {
    const r = reader(SUI_CHAIN_IDS.testnet);
    await verifySuiChain(r, "testnet");
    await expect(verifySuiChain(r, "mainnet")).rejects.toBeInstanceOf(SuiWrongChain);
  });

  it("checks against this build's network by default", async () => {
    setMainnetDeployForTests({ packageId: PKG, originalPackageId: PKG });
    await withEnvAsync({ SUI_NETWORK: "mainnet", SUI_ALLOW_MAINNET: "1", SUI_VAULT_PACKAGE_ID: PKG }, async () => {
      await expect(verifySuiChain(reader(SUI_CHAIN_IDS.testnet))).rejects.toBeInstanceOf(SuiWrongChain);
      await verifySuiChain(reader(SUI_CHAIN_IDS.mainnet));
    });
  });
});
