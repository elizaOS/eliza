import { assert, describe, it } from "@effect/vitest";
import {
  createSensitiveRequestDispatchRegistry,
  SensitiveRequestDispatchRegistryService,
  type DeliveryTarget,
  type SensitiveRequestDeliveryAdapter,
} from "../src/sensitive-request-dispatch.vibe";
import type { IAgentRuntime } from "../src/types/runtime.vibe";

function makeAdapter(
  target: DeliveryTarget,
  overrides: Partial<SensitiveRequestDeliveryAdapter> = {},
): SensitiveRequestDeliveryAdapter {
  return {
    target,
    deliver: async () => ({ delivered: true, target }),
    ...overrides,
  };
}

describe("SensitiveRequestDispatchRegistry hardening", () => {
  it("ignores null, non-object, array, blank-target, missing-deliver, and non-function supportsChannel adapters on register", () => {
    const reg = createSensitiveRequestDispatchRegistry();
    for (const bad of [
      null,
      undefined,
      "bad",
      42,
      [],
      { target: "", deliver: async () => ({ delivered: true, target: "dm" }) },
      { target: "   ", deliver: async () => ({ delivered: true, target: "dm" }) },
      { target: "dm" },
      {
        target: "dm",
        deliver: async () => ({ delivered: true, target: "dm" }),
        supportsChannel: true,
      },
    ]) {
      reg.register(bad as unknown as SensitiveRequestDeliveryAdapter);
    }
    assert.deepStrictEqual(reg.list(), []);
    assert.isUndefined(reg.get("dm"));
    assert.isUndefined(reg.resolve?.("dm", "inbox", undefined));
  });

  it("isolates throwing supportsChannel predicates in resolve so later adapters still match", () => {
    const reg = createSensitiveRequestDispatchRegistry();
    const broken = makeAdapter("dm", {
      supportsChannel: () => {
        throw new Error("channel probe crashed");
      },
    });
    const healthy = makeAdapter("dm", {
      supportsChannel: (id) => id === "inbox",
    });
    reg.register(broken);
    reg.register(healthy);

    assert.strictEqual(reg.resolve?.("dm", "inbox", undefined), healthy);
  });

  it("clears all registered slots on service stop() even if an adapter's target property was mutated after register", async () => {
    const svc = new SensitiveRequestDispatchRegistryService({} as IAgentRuntime);
    const dmAdapter = makeAdapter("dm");
    const linkAdapter = makeAdapter("public_link");
    svc.register(dmAdapter);
    svc.register(linkAdapter);

    // Mutate target after registration
    (dmAdapter as { target: DeliveryTarget }).target = "public_link";

    await svc.stop();
    assert.deepStrictEqual(svc.list(), []);
    assert.isUndefined(svc.get("dm"));
    assert.isUndefined(svc.get("public_link"));
  });

  it("returns undefined for blank or non-string targets on get/resolve without throwing", () => {
    const reg = createSensitiveRequestDispatchRegistry();
    reg.register(makeAdapter("dm"));
    assert.isUndefined(reg.get("" as DeliveryTarget));
    assert.isUndefined(reg.get(null as unknown as DeliveryTarget));
    assert.isUndefined(reg.resolve?.("   " as DeliveryTarget, "inbox", undefined));
    reg.unregister(null as unknown as DeliveryTarget);
    assert.strictEqual(reg.list().length, 1);
  });
});
