import { assert, describe, it } from "@effect/vitest";
import { ElizaError } from "../src/errors.vibe";
import {
  MESSAGE_INTERACTION_HOST_SERVICE,
  resolveMessageInteractionHostOrThrow,
} from "../src/messaging/interaction-host.vibe";
import type { IAgentRuntime } from "../src/types/runtime.vibe";

function makeValidHost() {
  return {
    prepare: async () => {
      throw new Error("stub");
    },
    consume: async () => ({ status: "in_progress" as const }),
    revoke: async () => {
      throw new Error("stub");
    },
    get: async () => null,
    registerEffectHandler: () => () => {},
  };
}

describe("resolveMessageInteractionHost contract hardening", () => {
  it("throws ElizaError for primitive or function registrations instead of returning null", () => {
    for (const bad of ["broken", "", 42, 0, Number.NaN, true, false, () => {}]) {
      const runtime = {
        getService: (type: string) =>
          type === MESSAGE_INTERACTION_HOST_SERVICE ? bad : null,
      } as unknown as IAgentRuntime;

      let caught: unknown;
      try {
        resolveMessageInteractionHostOrThrow(runtime);
      } catch (err) {
        caught = err;
      }
      assert.isTrue(caught instanceof ElizaError);
      assert.strictEqual(
        (caught as ElizaError).code,
        "INVALID_MESSAGE_INTERACTION_HOST_SERVICE",
      );
    }
  });

  it("rejects array-spoofed hosts carrying all 5 method names", () => {
    const spoofed = Object.assign([], makeValidHost());
    const runtime = {
      getService: () => spoofed,
    } as unknown as IAgentRuntime;

    let caught: unknown;
    try {
      resolveMessageInteractionHostOrThrow(runtime);
    } catch (err) {
      caught = err;
    }
    assert.isTrue(caught instanceof ElizaError);
    assert.strictEqual(
      (caught as ElizaError).code,
      "INVALID_MESSAGE_INTERACTION_HOST_SERVICE",
    );
  });

  it("rejects getter-backed or Object.prototype-inherited methods without invoking getters", () => {
    let getterCalls = 0;
    const withGetter = {
      ...makeValidHost(),
    };
    Object.defineProperty(withGetter, "prepare", {
      configurable: true,
      enumerable: true,
      get() {
        getterCalls += 1;
        return async () => {
          throw new Error("boom");
        };
      },
    });
    const runtime = {
      getService: () => withGetter,
    } as unknown as IAgentRuntime;

    let caught: unknown;
    try {
      resolveMessageInteractionHostOrThrow(runtime);
    } catch (err) {
      caught = err;
    }
    assert.strictEqual(getterCalls, 0);
    assert.isTrue(caught instanceof ElizaError);
    assert.strictEqual(
      (caught as ElizaError).code,
      "INVALID_MESSAGE_INTERACTION_HOST_SERVICE",
    );
  });

  it("returns null for null/undefined/malformed runtimes and resolves valid class instances", () => {
    assert.isNull(resolveMessageInteractionHostOrThrow(null as unknown as IAgentRuntime));
    assert.isNull(resolveMessageInteractionHostOrThrow(undefined as unknown as IAgentRuntime));
    assert.isNull(resolveMessageInteractionHostOrThrow([] as unknown as IAgentRuntime));

    class HostImpl {
      prepare = async () => {
        throw new Error("stub");
      };
      async consume() {
        return { status: "in_progress" as const };
      }
      async revoke() {
        throw new Error("stub");
      }
      async get() {
        return null;
      }
      registerEffectHandler() {
        return () => {};
      }
    }
    const instance = new HostImpl();
    const runtime = {
      getService: (t: string) =>
        t === MESSAGE_INTERACTION_HOST_SERVICE ? instance : null,
    } as unknown as IAgentRuntime;
    assert.strictEqual(
      resolveMessageInteractionHostOrThrow(runtime) as unknown,
      instance,
    );

    const pollutedHost: Record<string, unknown> = makeValidHost();
    delete pollutedHost.consume;
    Object.defineProperty(Object.prototype, "consume", {
      configurable: true,
      writable: true,
      value: async () => ({ status: "in_progress" as const }),
    });
    try {
      let caught: unknown;
      try {
        resolveMessageInteractionHostOrThrow({
          getService: () => pollutedHost,
        } as unknown as IAgentRuntime);
      } catch (err) {
        caught = err;
      }
      assert.isTrue(caught instanceof ElizaError);
      assert.strictEqual(
        (caught as ElizaError).code,
        "INVALID_MESSAGE_INTERACTION_HOST_SERVICE",
      );
    } finally {
      delete (Object.prototype as Record<string, unknown>).consume;
    }
  });
});
