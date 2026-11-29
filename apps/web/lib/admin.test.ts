import { afterEach, describe, expect, it } from "vitest";
import { isAdmin, txFrom, weekOf } from "./admin";
import type { OwnerSession } from "./owner";

const owner = (accountId: string, demo = false) => ({ accountId, demo, chain: "stellar", publicKey: null }) as unknown as OwnerSession;

describe("admin", () => {
  afterEach(() => {
    delete process.env.BURSR_ADMIN_IDS;
  });

  it("lets in only the owner IDs listed in BURSR_ADMIN_IDS", () => {
    process.env.BURSR_ADMIN_IDS = "stellar:CAAA, stellar:GBBB";
    expect(isAdmin(owner("stellar:CAAA"))).toBe(true);
    expect(isAdmin(owner("stellar:GBBB"))).toBe(true);
    expect(isAdmin(owner("stellar:CZZZ"))).toBe(false);
    expect(isAdmin(null)).toBe(false);
  });

  it("lets nobody in when the list is empty, and never the demo owner", () => {
    expect(isAdmin(owner("stellar:CAAA"))).toBe(false);
    process.env.BURSR_ADMIN_IDS = "demo";
    expect(isAdmin(owner("demo", true))).toBe(false);
  });

  it("groups by the Monday of the week, in UTC", () => {
    expect(weekOf(new Date("2026-11-29T18:00:00Z"))).toBe("2026-11-23"); // a Sunday
    expect(weekOf(new Date("2026-11-30T00:00:00Z"))).toBe("2026-11-30"); // a Monday
  });

  it("finds a payment's Stellar transaction in its references", () => {
    expect(txFrom(JSON.stringify(["key:1", "tx:abc"]))).toBe("abc");
    expect(txFrom("[]")).toBeNull();
    expect(txFrom("not json")).toBeNull();
  });
});
