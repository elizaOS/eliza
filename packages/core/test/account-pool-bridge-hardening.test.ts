import { assert, describe, it } from "@effect/vitest";
import {
  ANTHROPIC_ACCOUNT_POOL_BRIDGE_SYMBOL,
  CODING_AGENT_SELECTOR_BRIDGE_SYMBOL,
  getAnthropicAccountPoolBridge,
  getCodingAgentSelectorBridge,
  setAnthropicAccountPoolBridge,
  setCodingAgentSelectorBridge,
  type AnthropicAccountPoolBridge,
  type CodingAgentSelectorBridge,
} from "../src/account-pool-bridge.vibe";
import { setAmbientSlot } from "../src/ambient-context.vibe";

function makeAnthropicBridge(): AnthropicAccountPoolBridge {
  return {
    selectAnthropicSubscription: async () => null,
    getAccessToken: async () => null,
    markInvalid: async () => {},
    markRateLimited: async () => {},
  };
}

function makeCodingBridge(): CodingAgentSelectorBridge {
  return {
    describe: () => ({}),
    select: async () => null,
    markRateLimited: async () => {},
    markNeedsReauth: async () => {},
    recordUsage: async () => {},
  };
}

describe("account-pool-bridge contract hardening", () => {
  it("rejects malformed, primitive, and array-spoofed AnthropicAccountPoolBridge values on set", () => {
    try {
      const valid = makeAnthropicBridge();
      setAnthropicAccountPoolBridge(valid);
      assert.strictEqual(getAnthropicAccountPoolBridge(), valid);

      for (const bad of [
        "broken",
        42,
        true,
        {},
        { selectAnthropicSubscription: async () => null },
        Object.assign([], valid),
      ]) {
        setAnthropicAccountPoolBridge(bad as unknown as AnthropicAccountPoolBridge);
        assert.isNull(getAnthropicAccountPoolBridge());
      }
    } finally {
      setAnthropicAccountPoolBridge(null);
    }
  });

  it("rejects malformed, primitive, and array-spoofed CodingAgentSelectorBridge values on set", () => {
    try {
      const valid = makeCodingBridge();
      setCodingAgentSelectorBridge(valid);
      assert.strictEqual(getCodingAgentSelectorBridge(), valid);

      for (const bad of [
        "broken",
        123,
        {},
        { describe: () => ({}) },
        Object.assign([], valid),
      ]) {
        setCodingAgentSelectorBridge(bad as unknown as CodingAgentSelectorBridge);
        assert.isNull(getCodingAgentSelectorBridge());
      }
    } finally {
      setCodingAgentSelectorBridge(null);
    }
  });

  it("rejects getter-backed or Object.prototype-inherited methods without invoking getters", () => {
    try {
      let reads = 0;
      const withGetter = { ...makeAnthropicBridge() };
      Object.defineProperty(withGetter, "getAccessToken", {
        configurable: true,
        enumerable: true,
        get() {
          reads += 1;
          return async () => "secret";
        },
      });
      setAnthropicAccountPoolBridge(withGetter as unknown as AnthropicAccountPoolBridge);
      assert.strictEqual(reads, 0);
      assert.isNull(getAnthropicAccountPoolBridge());

      const partial: Record<string, unknown> = { ...makeCodingBridge() };
      delete partial.recordUsage;
      Object.defineProperty(Object.prototype, "recordUsage", {
        configurable: true,
        writable: true,
        value: async () => {},
      });
      try {
        setCodingAgentSelectorBridge(partial as unknown as CodingAgentSelectorBridge);
        assert.isNull(getCodingAgentSelectorBridge());
      } finally {
        delete (Object.prototype as Record<string, unknown>).recordUsage;
      }
    } finally {
      setAnthropicAccountPoolBridge(null);
      setCodingAgentSelectorBridge(null);
    }
  });

  it("fails closed to null when ambient slots are directly populated with invalid values, while preserving valid class instances", () => {
    try {
      setAmbientSlot(ANTHROPIC_ACCOUNT_POOL_BRIDGE_SYMBOL, { broken: true });
      assert.isNull(getAnthropicAccountPoolBridge());

      setAmbientSlot(CODING_AGENT_SELECTOR_BRIDGE_SYMBOL, Object.assign([], makeCodingBridge()));
      assert.isNull(getCodingAgentSelectorBridge());

      class AnthropicImpl implements AnthropicAccountPoolBridge {
        async selectAnthropicSubscription() {
          return null;
        }
        async getAccessToken() {
          return null;
        }
        async markInvalid() {}
        async markRateLimited() {}
      }
      const instance = new AnthropicImpl();
      setAnthropicAccountPoolBridge(instance);
      assert.strictEqual(getAnthropicAccountPoolBridge(), instance);
    } finally {
      setAnthropicAccountPoolBridge(null);
      setCodingAgentSelectorBridge(null);
    }
  });
});
