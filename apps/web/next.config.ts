import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import type { NextConfig } from "next";
import { parse } from "dotenv";

// The .env at the repo root is loaded by lib/env.ts (see the note there); here only BURSR_CHAIN and STELLAR_NETWORK are read from it.
const rootEnvFile = path.resolve(import.meta.dirname, "../../.env");
const rootEnv: Record<string, string> = existsSync(rootEnvFile) ? parse(readFileSync(rootEnvFile)) : {};
// Read the way lib/env.ts reads it: an inline "# comment" dropped, then trimmed.
const envValue = (key: string) => (process.env[key] ?? rootEnv[key])?.replace(/\s+#.*$/, "").trim();

// Cache Components is off: every Bursr page shows live data from the local
// database, so pages render per request (see `connection()` in each page).
const nextConfig: NextConfig = {
  // The Stellar edition (BURSR_CHAIN=stellar) shows Stellar wallets, the Sui edition
  // (BURSR_CHAIN=sui) shows Sui passkey wallets; the browser learns it at build time.
  env: {
    NEXT_PUBLIC_BURSR_CHAIN: process.env.BURSR_CHAIN ?? rootEnv.BURSR_CHAIN ?? "near",
    NEXT_PUBLIC_STELLAR_NETWORK: process.env.STELLAR_NETWORK ?? rootEnv.STELLAR_NETWORK ?? "testnet",
    // Mainnet only with the mainnet switch (SUI_ALLOW_MAINNET=1, lib/sui-network.ts suiMainnetOn): fixed at build time.
    NEXT_PUBLIC_SUI_NETWORK: envValue("SUI_NETWORK") === "mainnet" && envValue("SUI_ALLOW_MAINNET") === "1" ? "mainnet" : "testnet",
  },
  // Pages were renamed to match the menu; old links (e.g. in Telegram messages) still work.
  async redirects() {
    return [
      { source: "/plan", destination: "/payments", permanent: true },
      { source: "/statement", destination: "/records", permanent: true },
      { source: "/payees", destination: "/people", permanent: true },
      { source: "/payees/:id", destination: "/people/:id", permanent: true },
      { source: "/setup", destination: "/spending-rules", permanent: true },
      { source: "/api/statement.csv", destination: "/api/records.csv", permanent: true },
    ];
  },
  serverExternalPackages: ["better-sqlite3", "@prisma/adapter-better-sqlite3", "@phala/dcap-qvl"],
  turbopack: {
    root: path.resolve(import.meta.dirname, "../.."),
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
