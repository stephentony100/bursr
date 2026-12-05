// Which edition this build is, safe for the browser and the server: the Stellar
// edition when BURSR_CHAIN=stellar, the Sui edition when BURSR_CHAIN=sui
// (next.config passes it to the browser).
export const STELLAR_EDITION = process.env.NEXT_PUBLIC_BURSR_CHAIN === "stellar";
export const SUI_EDITION = process.env.NEXT_PUBLIC_BURSR_CHAIN === "sui";
