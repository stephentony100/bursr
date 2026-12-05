// Which edition this build is, safe for the browser and the server: the Stellar
// edition when BURSR_CHAIN=stellar, the Sui edition when BURSR_CHAIN=sui
// (next.config passes it to the browser).
export const STELLAR_EDITION = process.env.NEXT_PUBLIC_BURSR_CHAIN === "stellar";
export const SUI_EDITION = process.env.NEXT_PUBLIC_BURSR_CHAIN === "sui";

/**
 * The Sui network the browser's Sui wallet kit (components/wallet.ts) runs
 * on. The Sui edition uses its own network (SUI_NETWORK, passed to the browser
 * as NEXT_PUBLIC_SUI_NETWORK; testnet unless "mainnet"), so the owner's Sui
 * wallet and their Bursr wallet are on the same one. Every other edition keeps
 * Sui sign-in and top-ups on mainnet, as before.
 */
export function suiKitNetwork(chain = process.env.NEXT_PUBLIC_BURSR_CHAIN, configured = process.env.NEXT_PUBLIC_SUI_NETWORK): "mainnet" | "testnet" {
  if (chain !== "sui") return "mainnet";
  return configured === "mainnet" ? "mainnet" : "testnet";
}
