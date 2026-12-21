import { assert, describe, it } from "@effect/vitest";
import {
  getSwarmCoordinatorService,
  type ISwarmCoordinatorService,
  type SwarmCoordinatorRuntime,
} from "../src/types/swarm-coordinator.vibe";

function validCoordinator(): ISwarmCoordinatorService {
  return {
    subscribe: () => () => {},
    setChatCallback: () => {},
    setWsBroadcast: () => {},
    setAgentDecisionCallback: () => {},
    setSwarmCompleteCallback: () => {},
  };
}

describe("swarm-coordinator service contract hardening", () => {
  it("rejects empty objects, arrays, and partial implementations missing required ISwarmCoordinatorService methods", () => {
    const emptyRt: SwarmCoordinatorRuntime = { getService: () => ({}) };
    assert.strictEqual(getSwarmCoordinatorService(emptyRt), null);

    const arrayRt: SwarmCoordinatorRuntime = { getService: () => [] };
    assert.strictEqual(getSwarmCoordinatorService(arrayRt), null);

    const partialRt: SwarmCoordinatorRuntime = {
      getService: () => ({
        subscribe: () => () => {},
        setChatCallback: () => {},
      }),
    };
    assert.strictEqual(getSwarmCoordinatorService(partialRt), null);
  });

  it("rejects coordinators whose optional hook methods are non-function values", () => {
    const badOptionalRt: SwarmCoordinatorRuntime = {
      getService: () => ({
        ...validCoordinator(),
        getTaskContext: "not-a-function",
      }),
    };
    assert.strictEqual(getSwarmCoordinatorService(badOptionalRt), null);

    const badThreadRt: SwarmCoordinatorRuntime = {
      getService: () => ({
        ...validCoordinator(),
        getTaskThread: 123,
      }),
    };
    assert.strictEqual(getSwarmCoordinatorService(badThreadRt), null);
  });

  it("returns null safely when runtime is malformed or service getters throw during contract inspection", () => {
    assert.strictEqual(
      getSwarmCoordinatorService({} as unknown as SwarmCoordinatorRuntime),
      null,
    );
    assert.strictEqual(
      getSwarmCoordinatorService("invalid" as unknown as SwarmCoordinatorRuntime),
      null,
    );

    const throwingService = Object.defineProperty({}, "subscribe", {
      get() {
        throw new Error("getter exploded");
      },
    });
    const throwingRt: SwarmCoordinatorRuntime = { getService: () => throwingService };
    assert.strictEqual(getSwarmCoordinatorService(throwingRt), null);
  });

  it("returns a valid ISwarmCoordinatorService intact (including optional methods)", () => {
    const svc: ISwarmCoordinatorService = {
      ...validCoordinator(),
      getTaskContext: () => null,
      getAllTaskContexts: () => [],
      getTaskThread: async () => null,
    };
    const rt: SwarmCoordinatorRuntime = { getService: () => svc };
    assert.strictEqual(getSwarmCoordinatorService(rt), svc);
  });
});
