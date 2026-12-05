import { afterEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "./generated/prisma/client";
import { applyPlatformFee } from "./platform-fee";

const keep = { ...process.env };
afterEach(() => {
  process.env = { ...keep };
});

describe("Bursr's fee in the Sui edition", () => {
  it("is never added: the Sui edition has no Bursr fee (its fee account is a NEAR account)", async () => {
    Object.assign(process.env, { BURSAR_MODE: "live", BURSR_CHAIN: "sui", SUI_NETWORK: "testnet", BURSAR_FEE_BPS: "50", BURSAR_FEE_ACCOUNT_ID: "fees.near" });
    const untouched = {} as PrismaClient; // any database call would throw
    await expect(applyPlatformFee(untouched)).resolves.toBe(false);
  });
});
