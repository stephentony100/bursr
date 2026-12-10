import { existsSync } from "node:fs";
import path from "node:path";
import { config } from "dotenv";
import { z } from "zod";

// The one .env lives at the repo root. Next.js only reads apps/web/.env*, and
// @next/env caches its first load, so load the root file here, once, for every
// server-side reader (pages, actions, scripts). Variables already set win.
let rootEnvLoaded = false;
function loadRootEnv() {
  if (rootEnvLoaded) return;
  rootEnvLoaded = true;
  for (const dir of [process.cwd(), path.resolve(process.cwd(), ".."), path.resolve(process.cwd(), "../..")]) {
    const file = path.join(dir, ".env");
    if (existsSync(file) && existsSync(path.join(dir, "AGENTS.md"))) {
      config({ path: file, quiet: true });
      return;
    }
  }
}

// Every environment variable the app reads is declared here and listed in the
// root .env.example. Everything has a dry-run-safe default, so the app runs
// with no .env at all.

const optional = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== "" ? v.trim() : undefined));

const EnvSchema = z.object({
  BURSAR_MODE: z.enum(["dry-run", "live"]).default("dry-run"),
  // The agent runs in the background while the app runs; "off" stops it (tests, scripts).
  BURSAR_AGENT: z.enum(["on", "off"]).default("on"),
  // Terminal scripts only, when one Bursr holds several businesses: the owner's NEAR account.
  BURSAR_OWNER: optional,
  NEXT_PUBLIC_APP_URL: z.string().default("http://localhost:3000"),
  DATABASE_URL: z.string().default("file:./dev.db"),
  BURSAR_SESSION_SECRET: optional,
  // Live only: the passkey domain (WebAuthn rp_id). Defaults to the hostname of NEXT_PUBLIC_APP_URL.
  // Passkeys made under one domain only work there, so set it once and keep it (bursr.xyz in production).
  BURSAR_PASSKEY_RP_ID: optional,

  // The Agent API and NEAR Intents exist only on mainnet, so the owner signs in with a mainnet account.
  NEAR_NETWORK: z.enum(["testnet", "mainnet"]).default("mainnet"),
  NEAR_RPC_URL: optional.transform((v) => v ?? "https://rpc.mainnet.near.org"),

  // Live backend only; dry-run always uses the local policy simulator.
  AGENT_ACCOUNT_BACKEND: z.enum(["agent-api", "vault"]).default("agent-api"),
  AGENT_API_BASE_URL: z.string().default("https://api.demo.agentsonintents.com"),
  AGENT_API_KEY: optional,
  AGENT_API_AGENT_ID: optional,
  // 32 random bytes as hex; seals the agent's payment pass in the database (lib/grant-store.ts). Live only.
  BURSAR_DATA_KEY: optional,
  VAULT_CONTRACT_ID: optional,
  AGENT_ACCOUNT_ID: optional,
  AGENT_FUNCTION_CALL_PRIVATE_KEY: optional,

  ONECLICK_BASE_URL: z.string().default("https://1click.chaindefuser.com"),
  ONECLICK_API_KEY: optional,
  ONECLICK_SLIPPAGE_BPS: z.coerce.number().int().min(0).max(10_000).default(100),
  BURSAR_FEE_ACCOUNT_ID: optional,
  // Bursr's fee per plan in basis points (50 = 0.5%). Practice mode pays it to a made-up account;
  // live mode needs BURSAR_FEE_ACCOUNT_ID (a NEAR account receiving USDC), otherwise no fee.
  BURSAR_FEE_BPS: z.coerce.number().int().min(0).max(500).default(50),

  NEAR_AI_BASE_URL: z.string().default("https://cloud-api.near.ai/v1"),
  NEAR_AI_API_KEY: optional,
  NEAR_AI_MODEL: optional,
  // The agent you chat with (needs tool calling). Default: Qwen/Qwen3.6-35B-A3B-FP8, which runs in a verifiable TEE.
  NEAR_AI_CHAT_MODEL: optional,

  TELEGRAM_BOT_TOKEN: optional,

  // Which chain live mode runs on. "stellar": the Stellar edition (testnet): owners sign in with a Stellar
  // wallet and each business's Soroban vault (contracts/bursr-stellar-vault) holds its USDC and enforces the rules.
  // "sui": the Sui edition (testnet): owners sign in with a passkey and each business's Move vault
  // (contracts/bursr-sui-vault) holds its USDC and enforces the rules.
  BURSR_CHAIN: z.enum(["near", "stellar", "sui"]).default("near"),
  // testnet (default) or mainnet. Contract IDs and URLs per network: lib/stellar-network.ts.
  STELLAR_NETWORK: z.enum(["testnet", "mainnet"]).default("testnet"),
  // Overrides; empty means the network's own (mainnet has no public default RPC: set STELLAR_RPC_URL).
  STELLAR_RPC_URL: optional,
  STELLAR_NETWORK_PASSPHRASE: optional,
  STELLAR_FRIENDBOT_URL: optional,
  STELLAR_HORIZON_URL: optional,
  // Secret key of Bursr's fee account: it pays the network fees of passkey owners' transactions
  // and starts each agent's account. It also receives Bursr's naira fees (lib/bursr-fees.ts) and,
  // briefly, naira-in USDC on its way to a vault (lib/ramp-orders.ts).
  STELLAR_FEE_SECRET: optional,
  // Bursr's fee on each naira-in and cash-out, in basis points (50 = 0.5%), and its one-time
  // setup fee per business in US cents, taken with that business's first naira-in or cash-out.
  BURSR_RAMP_FEE_BPS: z.coerce.number().int().min(0).max(200).default(50),
  BURSR_SETUP_FEE_CENTS: z.coerce.number().int().min(0).max(500).default(50),
  // Who may open /admin: owner IDs as shown there (e.g. stellar:C… or stellar:G…), comma-separated.
  BURSR_ADMIN_IDS: optional,
  // Where "Send earnings to me" on /admin pays Bursr's earned USDC: a G… account with USDC added.
  // Set here only, never on the page, so a stolen admin login can't send it anywhere else.
  BURSR_EARNINGS_ADDRESS: optional,

  // Naira in and out (lib/ramp.ts). "practice": no real money, Stellar testnet only. "live": Linq's business API.
  LINQ_MODE: z.enum(["practice", "live"]).default("practice"),
  // Sui edition, pay fixed in naira: the highest naira-per-dollar rate Bursr accepts (lib/naira-pay.ts). Raise it only if the naira really falls past it.
  NAIRA_RATE_MAX_PER_USD: z.coerce.number().int().min(500).max(1_000_000).default(5000),
  LINQ_BASE_URL: optional,
  LINQ_API_KEY: optional,
  LINQ_WEBHOOK_SECRET: optional,
  // From Linq's signup; not used by the offramp today (kept for Linq's future auth extensions).
  // Where Linq sends naira-in USDC: "fee_account" (default; Bursr then deposits it into the
  // business's vault) or "vault" (straight to the vault, once Linq confirms it can pay a contract address).
  LINQ_ONRAMP_DELIVER_TO: z.enum(["fee_account", "vault"]).default("fee_account"),
  LINQ_BUSINESS_ID: optional,
  LINQ_API_SECRET: optional,
  // The uploaded vault wasm (public, not a secret). Each business deploys its own vault from it.
  STELLAR_VAULT_WASM_HASH: z.string().default("947b22793dfd1a660bd486f9b3aec2448f892d10f4950064e880b02d76b363d4"),

  // --- Sui edition (testnet by default; mainnet only with SUI_ALLOW_MAINNET=1) ---
  // testnet (default) or mainnet. URLs and the USDC type per network: lib/sui-network.ts.
  SUI_NETWORK: z.enum(["testnet", "mainnet"]).default("testnet"),
  // The mainnet switch: "1" lets SUI_NETWORK=mainnet run (real money: only with the owner's explicit OK, AGENTS.md
  // rule 2). Empty or "0" (the default) refuses mainnet. Every send also checks the node's chain id first.
  SUI_ALLOW_MAINNET: optional
    .refine((v) => v === undefined || v === "0" || v === "1", { message: "SUI_ALLOW_MAINNET must be 0 or 1." })
    .transform((v) => v === "1"),
  // Overrides; empty means the network's own default: https://fullnode.testnet.sui.io:443 on testnet,
  // https://fullnode.mainnet.sui.io:443 on mainnet (lib/sui-network.ts SUI_GRPC_DEFAULTS).
  SUI_GRPC_URL: optional,
  // The published vault package id. Empty reads contracts/bursr-sui-vault/testnet.json on testnet and
  // contracts/bursr-sui-vault/mainnet.json on mainnet (written by npm run vault:sui:publish:mainnet, locked for good).
  SUI_VAULT_PACKAGE_ID: optional,
  // The package id as first published: vault types keep this id across upgrades. Empty reads testnet.json or mainnet.json
  // (when SUI_VAULT_PACKAGE_ID is empty), otherwise the package id. Only the current package id is ever called.
  SUI_VAULT_ORIGINAL_PACKAGE_ID: optional,
  // Bursr's sponsor account (a `suiprivkey…` string): pays every network fee for owner and agent
  // transactions on Sui, sponsoring them (it never sends an owner call). Required for live Sui.
  SUI_SPONSOR_SECRET: optional,
  // The most network fee Bursr pays for one sponsored transaction, in MIST. Empty means 0.5 SUI (500000000).
  SUI_MAX_SPONSORED_GAS: optional,
  // The network fees Bursr pays for one business's agent transactions in a day, in MIST. Empty means 0.2 SUI (200000000).
  // Past it, the agent waits until the next day. The agent's emergency pause is never refused by it (still counted).
  SUI_DAILY_FEE_BUDGET: optional,
  // The network fees Bursr pays for one business's own approvals (passkey) in a day, in MIST, apart from the agent's.
  // Empty means 0.5 SUI (500000000). Past it, the owner is told to try again tomorrow; pausing payments is never refused
  // for it.
  SUI_DAILY_OWNER_FEE_BUDGET: optional,
  // The most network fee Bursr's sponsor pays in a UTC day across every business (owner, agent, sweeps and practice),
  // in MIST. Empty means 5 SUI (5000000000). Past it the agent tries again in 15-30 minutes, owners are told Bursr is
  // busy, sweeps wait. Only the agent's emergency pause and each business's first 3 pauses a UTC day skip it.
  SUI_DAILY_SPONSOR_CEILING: optional,
  // Of that ceiling, the most (percent, 1-100) owner approvals, sweeps and practice top-ups may use together, spent and
  // held: the rest is kept for agent payments. Empty means 60.
  SUI_SPONSOR_NON_AGENT_PERCENT: optional,
  // The network fees Bursr pays in a day, per business, to pull in coins sent to its vault's address, in MIST.
  // Kept apart from the agent's allowance so nobody can use that up by sending dust. Empty means 0.05 SUI (50000000).
  SUI_DAILY_SWEEP_BUDGET: optional,
  // Bursr's own Sui address for its naira fees (0.5% plus a one-time $0.50 setup). When set, it goes on a wallet's
  // approved list with the owner's confirm once someone is paid in naira, so the agent can pay Bursr's fee on naira pay.
  // Empty: no naira fee is taken on Sui. Public, not a secret.
  BURSR_SUI_EARNINGS_ADDRESS: optional.refine((v) => v === undefined || /^0x[0-9a-fA-F]{64}$/.test(v), {
    message: "BURSR_SUI_EARNINGS_ADDRESS must be a Sui address: 0x and 64 hex characters.",
  }),
  // Practice naira on Sui testnet only (LINQ_MODE=practice): the address Bursr's stand-in for Linq uses, which the vault
  // really pays test USDC to for naira payouts and cash-outs (the bank side is simulated). Empty: Bursr's sponsor's own
  // address (from SUI_SPONSOR_SECRET). Public, not a secret. Never used on mainnet or with Linq live.
  SUI_PRACTICE_LINQ_ADDRESS: optional.refine((v) => v === undefined || /^0x[0-9a-fA-F]{64}$/.test(v), {
    message: "SUI_PRACTICE_LINQ_ADDRESS must be a Sui address: 0x and 64 hex characters.",
  }),
});

export type Env = z.infer<typeof EnvSchema>;

/** Strips inline `# comments` that some .env loaders leave on values. */
function clean(source: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(source)) {
    out[k] = v?.replace(/\s+#.*$/, "");
  }
  return out;
}

export function readEnv(source?: Record<string, string | undefined>): Env {
  if (!source) loadRootEnv();
  return EnvSchema.parse(clean(source ?? process.env));
}

export const isDryRun = (env: Env = readEnv()) => env.BURSAR_MODE === "dry-run";
