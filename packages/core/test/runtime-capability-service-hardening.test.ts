import { assert, describe, it } from "@effect/vitest";
import {
  RuntimeCapabilityService,
  type CapabilityStrategy,
} from "../src/services/runtime-capability-service.vibe";
import type {
  CapabilityAvailability,
  CapabilityEnvironment,
  ElizaCapabilityRouter,
  FileCapability,
} from "../src/capabilities/protocol.vibe";
import type { IAgentRuntime } from "../src/types/runtime.vibe";

const dummyRuntime = {} as unknown as IAgentRuntime;

function makeFs(tag: string): FileCapability {
  return { tag } as unknown as FileCapability;
}

function makeAvail(environment: CapabilityEnvironment): Promise<CapabilityAvailability> {
  return Promise.resolve({
    available: true,
    environment,
    capabilities: {},
  } as unknown as CapabilityAvailability);
}

describe("RuntimeCapabilityService hardening", () => {
  it("defensively copies strategies in constructor and setStrategies so external mutation cannot tamper routing", () => {
    const firstFs = makeFs("first");
    const injectedFs = makeFs("injected");
    const strategies: CapabilityStrategy[] = [
      {
        id: "s1",
        environment: "desktop",
        availability: () => makeAvail("desktop"),
        fs: firstFs,
      },
    ];
    const svc = new RuntimeCapabilityService(dummyRuntime, { strategies });
    strategies.unshift({
      id: "evil",
      environment: "mobile",
      availability: () => makeAvail("mobile"),
      fs: injectedFs,
    });
    assert.strictEqual(svc.fs, firstFs);
    assert.strictEqual(svc.environment, "desktop");

    const replacement: CapabilityStrategy[] = [
      {
        id: "s2",
        environment: "desktop",
        availability: () => makeAvail("desktop"),
        fs: firstFs,
      },
    ];
    svc.setStrategies(replacement);
    replacement.length = 0;
    assert.strictEqual(svc.fs, firstFs);
  });

  it("reads each strategy capability once (no TOCTOU double-read) and ignores non-object or prototype-inherited capabilities", () => {
    let getterReads = 0;
    const validFs = makeFs("valid");
    const flakyStrategy = {
      id: "flaky",
      environment: "desktop",
      availability: () => makeAvail("desktop"),
      get fs() {
        getterReads += 1;
        return getterReads === 1 ? validFs : undefined;
      },
    } as unknown as CapabilityStrategy;

    const primitiveStrategy: CapabilityStrategy = {
      id: "prim",
      environment: "desktop",
      availability: () => makeAvail("desktop"),
      fs: "not-a-capability" as unknown as FileCapability,
    };

    const svc = new RuntimeCapabilityService(dummyRuntime, {
      strategies: [primitiveStrategy, flakyStrategy],
    });
    const resolved = svc.fs;
    assert.strictEqual(resolved, validFs);
    assert.strictEqual(getterReads, 1);

    Object.defineProperty(Object.prototype, "pty", {
      configurable: true,
      writable: true,
      value: { polluted: true },
    });
    try {
      const emptySvc = new RuntimeCapabilityService(dummyRuntime, {
        strategies: [
          {
            id: "empty",
            environment: "desktop",
            availability: () => makeAvail("desktop"),
          },
        ],
      });
      assert.isUndefined((emptySvc.pty as unknown as Record<string, unknown>).polluted);
    } finally {
      delete (Object.prototype as Record<string, unknown>).pty;
    }
  });

  it("ignores null/non-object entries in strategies and non-array inputs without crashing", () => {
    const validFs = makeFs("ok");
    const svc = new RuntimeCapabilityService(dummyRuntime, {
      strategies: [
        null as unknown as CapabilityStrategy,
        undefined as unknown as CapabilityStrategy,
        42 as unknown as CapabilityStrategy,
        [] as unknown as CapabilityStrategy,
        {
          id: "good",
          environment: "desktop",
          availability: () => makeAvail("desktop"),
          fs: validFs,
        },
      ],
    });
    assert.strictEqual(svc.fs, validFs);
    assert.strictEqual(svc.environment, "desktop");

    svc.setStrategies(null as unknown as CapabilityStrategy[]);
    assert.strictEqual(svc.environment, "unknown");
  });

  it("falls back safely when constructor or setFallback receives a malformed router", async () => {
    const svc = new RuntimeCapabilityService(dummyRuntime, {
      fallback: null as unknown as ElizaCapabilityRouter,
    });
    assert.strictEqual(svc.environment, "unknown");
    const avail = await svc.availability();
    assert.strictEqual(avail.environment, "unknown");

    svc.setFallback({} as unknown as ElizaCapabilityRouter);
    assert.strictEqual(svc.environment, "unknown");
    assert.isDefined(svc.fs);
    const avail2 = await svc.availability();
    assert.strictEqual(avail2.environment, "unknown");
  });
});
