// Network names for people (no server code here, so pages in the browser can use it too).

export const CHAIN_NAMES: Record<string, string> = {
  near: "NEAR",
  tron: "Tron",
  base: "Base",
  arb: "Arbitrum",
  sol: "Solana",
  eth: "Ethereum",
  pol: "Polygon",
  bsc: "BNB Chain",
  op: "Optimism",
  avax: "Avalanche",
  sui: "Sui",
  stellar: "Stellar",
  "ngn-bank": "a Nigerian bank",
};

export const chainName = (id: string) => CHAIN_NAMES[id] ?? id.toUpperCase();

/**
 * The block explorers a link to a payment on each chain may point at (the host, or a subdomain of it). A link from a
 * service (1Click's `explorerUrl`) is shown only when it is https and on its chain's list: never an arbitrary host.
 */
export const CHAIN_EXPLORERS: Record<string, readonly string[]> = {
  near: ["nearblocks.io", "pikespeak.ai"],
  tron: ["tronscan.org", "tronscan.io"],
  base: ["basescan.org"],
  arb: ["arbiscan.io"],
  sol: ["solscan.io", "explorer.solana.com"],
  eth: ["etherscan.io"],
  pol: ["polygonscan.com"],
  bsc: ["bscscan.com"],
  op: ["optimistic.etherscan.io"],
  avax: ["snowtrace.io", "snowscan.xyz"],
  sui: ["suiscan.xyz", "suivision.xyz"],
  stellar: ["stellar.expert"],
};

function onList(host: string, hosts: readonly string[]): boolean {
  return hosts.some((h) => host === h || host.endsWith(`.${h}`));
}

/**
 * `url` as given when it is a well-formed https link to one of `chain`'s explorers (CHAIN_EXPLORERS), else null. With
 * no chain, any listed explorer. So no `javascript:` link, no plain http and no other host ever reaches a page.
 */
export function explorerLink(url: string | null | undefined, chain?: string): string | null {
  if (!url || url.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  const hosts = chain ? (CHAIN_EXPLORERS[chain] ?? []) : Object.values(CHAIN_EXPLORERS).flat();
  return onList(host, hosts) ? u.href : null;
}

/** How a payout choice reads on screen: "USDC on Base", or "Naira to a Nigerian bank". */
export function payoutTokenLabel(t: { symbol: string; chain: string }): string {
  return t.chain === "ngn-bank" ? "Naira to a Nigerian bank" : `${t.symbol} on ${chainName(t.chain)}`;
}
