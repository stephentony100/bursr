import { describe, expect, it } from "vitest";
import { SUI_STEP_TITLES, suiSetupPending, suiSetupView } from "./sui-setup";

// Sui edition screens: the Bursr wallet's state, from what Bursr recorded.

describe("which Bursr wallet view the Sui edition shows", () => {
  it("no wallet yet: create it", () => {
    expect(suiSetupView(null, false)).toBe("create");
    expect(suiSetupView(null, true)).toBe("create");
  });

  it("a setup sent but not confirmed: being set up, never a second create, and nothing to confirm yet", () => {
    expect(suiSetupView({ backend: "sui-pending" }, false)).toBe("setting_up");
    expect(suiSetupView({ backend: "sui-pending" }, true)).toBe("setting_up");
    expect(suiSetupPending({ backend: "sui-pending" })).toBe(true);
  });

  it("a wallet on the network: ready, or changes to confirm", () => {
    expect(suiSetupView({ backend: "sui" }, false)).toBe("ready");
    expect(suiSetupView({ backend: "sui" }, true)).toBe("confirm");
    expect(suiSetupPending({ backend: "sui" })).toBe(false);
    expect(suiSetupPending(null)).toBe(false);
  });

  it("other editions' wallets are never 'being set up'", () => {
    expect(suiSetupPending({ backend: "stellar" })).toBe(false);
    expect(suiSetupPending({ backend: "agent-api" })).toBe(false);
  });

  it("the last setup step is called Create your Bursr wallet", () => {
    expect(SUI_STEP_TITLES.agent).toBe("Create your Bursr wallet");
  });
});
