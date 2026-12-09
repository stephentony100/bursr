// Which Sui network the Sui edition runs on, and its public settings: no secrets
// here (the sponsor key is read in lib/sui.ts). Testnet only this milestone;
// mainnet has no published vault package yet.
import testnetDeploy from "../../../contracts/bursr-sui-vault/testnet.json";
import type { PayoutToken } from "./domain";
import { readEnv } from "./env";

export type SuiNetworkName = "testnet" | "mainnet";
export type SuiExplorerKind = "object" | "tx" | "account";

export interface SuiNetwork {
  network: SuiNetworkName;
  grpcUrl: string;
  graphqlUrl: string;
  packageId: string;
  /** The package id as first published. Vault types (`<id>::vault::Vault<T>`) keep it across upgrades. */
  originalPackageId: string;
  usdcType: string;
  explorer: (kind: SuiExplorerKind, id: string) => string;
}

// Circle's USDC on Sui (developers.circle.com usdc-contract-addresses), cited in sui-move-facts.md item 10.
const SUI_USDC_TYPES: Record<SuiNetworkName, string> = {
  testnet: "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC",
  mainnet: "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC",
};

export const SUI_TESTNET_ONLY = "The Sui edition runs on testnet only for now.";

/**
 * The network this build runs on. Testnet only for now: mainnet would move real
 * money, which needs the human's explicit OK (AGENTS.md rule 2), so it is refused here.
 */
export function suiNetwork(): SuiNetwork {
  const env = readEnv();
  const network = env.SUI_NETWORK;
  if (network !== "testnet") throw new Error(SUI_TESTNET_ONLY);
  const grpcUrl = env.SUI_GRPC_URL ?? `https://fullnode.${network}.sui.io:443`;
  const graphqlUrl = `https://graphql.${network}.sui.io/graphql`;
  const packageId = env.SUI_VAULT_PACKAGE_ID ?? (network === "testnet" ? testnetDeploy.packageId : undefined);
  if (!packageId) throw new Error("Set SUI_VAULT_PACKAGE_ID: there's no published mainnet vault package yet.");
  return {
    network,
    grpcUrl,
    graphqlUrl,
    packageId,
    // testnet.json's record applies only when its package id is the one in use.
    originalPackageId:
      env.SUI_VAULT_ORIGINAL_PACKAGE_ID ??
      (network === "testnet" && !env.SUI_VAULT_PACKAGE_ID ? testnetDeploy.originalPackageId : undefined) ??
      packageId,
    usdcType: SUI_USDC_TYPES[network],
    explorer: (kind, id) => `https://suiscan.xyz/${network}/${kind}/${id}`,
  };
}

/** Native USDC on this build's Sui network (lib/sui-network.ts), as a PayoutToken. 6 decimals, like Circle's USDC everywhere else. */
export function suiUsdcToken(): PayoutToken {
  return { assetId: suiNetwork().usdcType, symbol: "USDC", chain: "sui", decimals: 6 };
}

/**
 * True only where Sui naira practice runs (M5 Task 6, lib/sui-practice.ts): the live Sui edition (BURSAR_MODE=live,
 * BURSR_CHAIN=sui) on Sui testnet, with LINQ_MODE not live. Read from env (isSuiEdition() refuses mainnet until the
 * mainnet switch). Here, with no other imports, so lib/sui.ts can check it too.
 */
export function suiNairaPractice(): boolean {
  const env = readEnv();
  return env.BURSAR_MODE === "live" && env.BURSR_CHAIN === "sui" && env.SUI_NETWORK === "testnet" && env.LINQ_MODE !== "live";
}

/** True in the live Sui edition. Throws there if SUI_NETWORK isn't testnet (see suiNetwork). */
export function isSuiEdition(): boolean {
  const env = readEnv();
  const sui = env.BURSAR_MODE === "live" && env.BURSR_CHAIN === "sui";
  if (sui && env.SUI_NETWORK !== "testnet") throw new Error(SUI_TESTNET_ONLY);
  return sui;
}
