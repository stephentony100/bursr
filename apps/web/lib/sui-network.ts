// Which Sui network the Sui edition runs on, and its public settings: no secrets
// here (the sponsor key is read in lib/sui.ts). Testnet by default; mainnet only
// with the explicit switch SUI_ALLOW_MAINNET=1 (M5 Task 7), and every send waits
// until the network it talks to has proved it is that network (verifySuiChain).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fromBase58, toHex } from "@mysten/sui/utils";
import testnetDeploy from "../../../contracts/bursr-sui-vault/testnet.json";
import type { PayoutToken } from "./domain";
import { readEnv, type Env } from "./env";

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

/** Mysten's public full nodes (gRPC), used when SUI_GRPC_URL is empty. */
export const SUI_GRPC_DEFAULTS: Record<SuiNetworkName, string> = {
  testnet: "https://fullnode.testnet.sui.io:443",
  mainnet: "https://fullnode.mainnet.sui.io:443",
};

/**
 * Each network's chain identifier: its genesis checkpoint digest, base58, as gRPC's getServiceInfo (the SDK's
 * getChainIdentifier) gives it. Read 9 Dec 2026, read-only, from GraphQL (`chainIdentifier` and
 * `checkpoint(sequenceNumber: 0) { digest }` agree on each network) and from Sui CLI 1.85.2 `sui client
 * chain-identifier` (mainnet: Hex 35834a8a, testnet: Hex 4c78adac, the first 4 bytes).
 */
export const SUI_CHAIN_IDS: Record<SuiNetworkName, string> = {
  mainnet: "4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S",
  testnet: "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD",
};

export const SUI_TESTNET_ONLY = "The Sui edition runs on testnet only for now.";

/** True only when SUI_NETWORK=mainnet and the explicit switch SUI_ALLOW_MAINNET=1 is on. */
export function suiMainnetOn(env: Env = readEnv()): boolean {
  return env.SUI_NETWORK === "mainnet" && env.SUI_ALLOW_MAINNET;
}

/**
 * The network's name, refusing mainnet unless the switch is on: mainnet moves real money, which needs the owner's
 * explicit OK (AGENTS.md rule 2). The switch is that OK, written into the server's settings.
 */
function suiNetworkName(env: Env): SuiNetworkName {
  if (env.SUI_NETWORK === "testnet") return "testnet";
  if (suiMainnetOn(env)) return "mainnet";
  throw new Error(SUI_TESTNET_ONLY);
}

/** What contracts/bursr-sui-vault/mainnet.json records (the publish script, scripts/mainnet-publish.mjs, writes it). */
export interface SuiMainnetDeploy {
  packageId: string;
  originalPackageId: string;
}

const PACKAGE_ID = /^0x[0-9a-fA-F]{64}$/;

/**
 * Reads and checks a mainnet.json: for mainnet, both package ids well formed, and the package locked for good
 * (`immutable: true`: its UpgradeCap destroyed, decision 4 of the M5 plan). Anything else is refused, never guessed.
 */
export function readMainnetDeploy(file: string): SuiMainnetDeploy {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${file} can't be read as JSON.`, { cause: e });
  }
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.network !== "mainnet") throw new Error(`${file} isn't a mainnet record.`);
  if (typeof r.packageId !== "string" || !PACKAGE_ID.test(r.packageId)) throw new Error(`${file} has no valid packageId.`);
  if (typeof r.originalPackageId !== "string" || !PACKAGE_ID.test(r.originalPackageId)) throw new Error(`${file} has no valid originalPackageId.`);
  if (r.immutable !== true) {
    throw new Error(`${file} says the mainnet vault isn't locked yet: finish npm run vault:sui:publish:mainnet before using it.`);
  }
  return { packageId: r.packageId, originalPackageId: r.originalPackageId };
}

/**
 * contracts/bursr-sui-vault/mainnet.json in the repo (found from the working directory, the way lib/env.ts finds .env),
 * or null. apps/web has its own AGENTS.md, so a folder with AGENTS.md but no contracts/ is not the root: keep looking up.
 */
export function mainnetDeployFile(cwd = process.cwd()): string | null {
  for (const dir of [cwd, path.resolve(cwd, ".."), path.resolve(cwd, "../..")]) {
    if (!existsSync(path.join(dir, "AGENTS.md"))) continue;
    const file = path.join(dir, "contracts", "bursr-sui-vault", "mainnet.json");
    if (existsSync(file)) return file;
  }
  return null;
}

let mainnetDeployCache: { deploy: SuiMainnetDeploy | null } | undefined;

/** The repo's mainnet.json, read once per process (null when there's none). Tests reset it with resetSuiNetworkCache. */
function repoMainnetDeploy(): SuiMainnetDeploy | null {
  if (!mainnetDeployCache) {
    const file = mainnetDeployFile();
    mainnetDeployCache = { deploy: file ? readMainnetDeploy(file) : null };
  }
  return mainnetDeployCache.deploy;
}

/** Tests only: forget the mainnet.json read and the chain checks passed. */
export function resetSuiNetworkCache() {
  mainnetDeployCache = undefined;
  verifiedChains = new WeakMap();
}

/** Tests only: stand in for a locked mainnet.json (null: none), until resetSuiNetworkCache. */
export function setMainnetDeployForTests(deploy: SuiMainnetDeploy | null) {
  mainnetDeployCache = { deploy };
}

/**
 * Mainnet's package ids: only a package locked for good, as mainnet.json records it (readMainnetDeploy refuses one
 * that isn't). SUI_VAULT_PACKAGE_ID and SUI_VAULT_ORIGINAL_PACKAGE_ID may repeat those ids, never replace them: a
 * setting can't point the app at an unlocked package.
 */
function mainnetPackage(env: Env): SuiMainnetDeploy {
  const deploy = repoMainnetDeploy();
  if (!deploy) throw new Error("There's no locked mainnet vault package yet (contracts/bursr-sui-vault/mainnet.json): publish it with npm run vault:sui:publish:mainnet.");
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (env.SUI_VAULT_PACKAGE_ID && !same(env.SUI_VAULT_PACKAGE_ID, deploy.packageId)) {
    throw new Error("SUI_VAULT_PACKAGE_ID isn't the locked mainnet package in contracts/bursr-sui-vault/mainnet.json. Clear it, or set it to that package.");
  }
  if (env.SUI_VAULT_ORIGINAL_PACKAGE_ID && !same(env.SUI_VAULT_ORIGINAL_PACKAGE_ID, deploy.originalPackageId)) {
    throw new Error("SUI_VAULT_ORIGINAL_PACKAGE_ID isn't the locked mainnet package's in contracts/bursr-sui-vault/mainnet.json. Clear it, or set it to that one.");
  }
  return deploy;
}

/**
 * The network this build runs on. Testnet by default; mainnet only with SUI_ALLOW_MAINNET=1 (otherwise refused with
 * SUI_TESTNET_ONLY). On mainnet the package is only ever the locked one in mainnet.json (mainnetPackage).
 */
export function suiNetwork(): SuiNetwork {
  const env = readEnv();
  const network = suiNetworkName(env);
  const grpcUrl = env.SUI_GRPC_URL ?? SUI_GRPC_DEFAULTS[network];
  const graphqlUrl = `https://graphql.${network}.sui.io/graphql`;
  // Testnet: SUI_VAULT_PACKAGE_ID, else testnet.json (whose record applies only when its package id is the one in use).
  const record = network === "mainnet" ? mainnetPackage(env) : env.SUI_VAULT_PACKAGE_ID ? null : testnetDeploy;
  const packageId = network === "mainnet" ? record!.packageId : (env.SUI_VAULT_PACKAGE_ID ?? record!.packageId);
  return {
    network,
    grpcUrl,
    graphqlUrl,
    packageId,
    originalPackageId: network === "mainnet" ? record!.originalPackageId : (env.SUI_VAULT_ORIGINAL_PACKAGE_ID ?? record?.originalPackageId ?? packageId),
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
 * BURSR_CHAIN=sui) on Sui testnet, with LINQ_MODE not live. Checks the network by name, so it is false on mainnet
 * whether or not the mainnet switch is on. Here, with no other imports, so lib/sui.ts can check it too.
 */
export function suiNairaPractice(): boolean {
  const env = readEnv();
  return env.BURSAR_MODE === "live" && env.BURSR_CHAIN === "sui" && env.SUI_NETWORK === "testnet" && env.LINQ_MODE !== "live";
}

/** True in the live Sui edition. Throws there if SUI_NETWORK is mainnet without the mainnet switch (see suiNetwork). */
export function isSuiEdition(): boolean {
  const env = readEnv();
  const sui = env.BURSAR_MODE === "live" && env.BURSR_CHAIN === "sui";
  if (sui) suiNetworkName(env);
  return sui;
}

// --- the chain check: is the node Bursr talks to really this network? -----------------------------------------------

/** Plain words for the owner; the detail goes in `cause`, for the logs. Nothing was sent. */
export class SuiWrongChain extends Error {
  constructor(detail: string) {
    super("Bursr is connected to the wrong Sui network, so it won't send anything. Nothing was sent.", { cause: new Error(detail) });
    this.name = "SuiWrongChain";
  }
}

/** The node couldn't be asked which network it is (unreachable, timed out): nothing was sent. Asked again next time. */
export class SuiChainUnchecked extends Error {
  constructor(cause: unknown) {
    super("Bursr couldn't check which Sui network it's connected to, so it won't send anything yet. Try again in a moment.", { cause });
    this.name = "SuiChainUnchecked";
  }
}

/** True for a chain-check refusal (SuiWrongChain or SuiChainUnchecked): certainly nothing was sent. */
export function isChainRefusal(e: unknown): boolean {
  return e instanceof SuiWrongChain || e instanceof SuiChainUnchecked;
}

/** Which network a chain identifier (base58, or hex: the full 32 bytes or the CLI's first 4) names, or null. */
export function suiNetworkOfChain(chain: string | null | undefined): SuiNetworkName | null {
  if (!chain) return null;
  const trimmed = chain.trim();
  const plain = trimmed.toLowerCase().replace(/^0x/, "");
  let hex: string | null = null;
  if (/^[0-9a-f]+$/.test(plain) && (plain.length === 8 || plain.length === 64)) {
    hex = plain;
  } else {
    try {
      const bytes = fromBase58(trimmed);
      if (bytes.length === 32) hex = toHex(bytes);
    } catch {
      return null;
    }
  }
  if (!hex) return null;
  for (const name of ["mainnet", "testnet"] as const) {
    const known = toHex(fromBase58(SUI_CHAIN_IDS[name]));
    if (hex.length === 64 ? hex === known : hex === known.slice(0, 8)) return name;
  }
  return null;
}

/** The one method the check needs: the SDK's getChainIdentifier (gRPC getServiceInfo). */
export interface SuiChainReader {
  getChainIdentifier(options?: { signal?: AbortSignal }): Promise<{ chainIdentifier: string }>;
}

const CHAIN_CHECK_TIMEOUT_MS = 20_000;
let verifiedChains = new WeakMap<object, SuiNetworkName>();

/**
 * Refuses (SuiWrongChain) unless the node `client` talks to reports `network`'s own chain identifier: so a mainnet
 * build never sends to a testnet node, and a testnet build (or a SUI_GRPC_URL pointed elsewhere) never sends on
 * mainnet. Every sending path calls it first (lib/sui.ts: sponsored owner and agent transactions, sweeps, practice
 * top-ups, executeSigned). A pass is remembered per client; a failure or an unreachable node is asked again next time.
 */
export async function verifySuiChain(client: SuiChainReader, network: SuiNetworkName = suiNetwork().network): Promise<void> {
  if (verifiedChains.get(client) === network) return;
  let chain: string;
  try {
    chain = (await client.getChainIdentifier({ signal: AbortSignal.timeout(CHAIN_CHECK_TIMEOUT_MS) })).chainIdentifier;
  } catch (e) {
    throw new SuiChainUnchecked(e);
  }
  // Only the exact full base58 digest counts from a node (gRPC getServiceInfo gives that form), never a short or hex one.
  if (chain !== SUI_CHAIN_IDS[network]) {
    throw new SuiWrongChain(`Bursr runs on Sui ${network} (chain ${SUI_CHAIN_IDS[network]}), but the node answered chain ${String(chain)} (${suiNetworkOfChain(chain) ?? "unknown"}).`);
  }
  verifiedChains.set(client, network);
}
