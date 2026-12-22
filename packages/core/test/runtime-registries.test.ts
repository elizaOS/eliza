import { expect, it, onTestFinished } from "vitest";
import { UnavailableCapabilityRouter } from "../src/capabilities/router.vibe";
import { inferenceTimingRegistry } from "../src/inference-timing.vibe";
import { AgentRuntime } from "../src/runtime.vibe";
import { ContextRegistry } from "../src/runtime/context-registry.vibe";
import { ResponseHandlerFieldRegistry } from "../src/runtime/response-handler-fields.vibe";
import { TurnControllerRegistry } from "../src/runtime/turn-controller.vibe";
import {
  createSensitiveRequestDispatchRegistry,
  type SensitiveRequestDeliveryAdapter,
} from "../src/sensitive-request-dispatch.vibe";
import { RuntimeCapabilityService } from "../src/services/runtime-capability-service.vibe";
import { Environment } from "../src/utils/environment.vibe";
import { UnionFind } from "../src/utils/union-find.vibe";
import { driver as actors } from "./drivers/core__internalActors.ts";

function createRuntime(options: ConstructorParameters<typeof AgentRuntime>[0] = {}) {
  const runtime = new AgentRuntime(options);
  onTestFinished(() => runtime.stop());
  return runtime;
}

// spec/core/anonymousIdentity.md, "Story: Construct anonymous agents with distinct generated names"
// spec/core/runtimeRunContext.md, "Story: Keep runtime run context explicit"
it("keeps generated agent names and active runs independent", () => {
  const first = createRuntime();
  const named = createRuntime({ character: { name: "Host", bio: ["local"] } });
  const second = createRuntime();
  expect(named.character.name).toBe("Host");
  expect(first.character.name).toMatch(/^Agent-[0-9]+$/);
  expect(second.character.name).toBe("Agent-" + (Number(first.character.name?.slice(6)) + 1));
  const run = first.startRun();
  const other = second.startRun();
  expect(first.getCurrentRunId()).toBe(run);
  expect(other).not.toBe(run);
  first.endRun();
  expect(second.getCurrentRunId()).toBe(other);
  second.endRun();
});

// spec/core/contextRegistry.md, "Story: Register an internally consistent context graph"
it("rejects a dangling context without replacing the live graph", () => {
  const registry = new ContextRegistry([{ id: "inbox" }]);
  expect(() => registry.registerMany([{ id: "draft", parents: ["absent"] }])).toThrow(/unknown context/);
  expect(registry.list().map(({ id }) => id)).toEqual(["inbox"]);
  const updated = registry.tryRegisterMany([{ id: "inbox" }, { id: "draft", parents: ["inbox"] }]);
  expect(updated.added).toEqual(["draft"]);
  expect(updated.skipped).toEqual(["inbox"]);
});

// spec/core/identityGroups.md, "Story: Merge identity groups without losing their members"
it("preserves all members when two identity groups join", () => {
  const identities = new UnionFind(["alice", "a", "bob", "b", "carol"]);
  identities.union("alice", "a");
  identities.union("bob", "b");
  identities.union("a", "b");
  expect(identities.componentOf("alice").sort()).toEqual(["a", "alice", "b", "bob"]);
  expect(identities.connected("alice", "carol")).toBe(false);
  expect(identities.groups().size).toBe(2);
});

// spec/core/environment.md, "Story: Cache environment reads with explicit invalidation"
it("retains a cached absence but uses each caller's fallback until invalidation", () => {
  const key = "ELIZA_TEST_RUNTIME_REGISTRY_VALUE";
  const before = process.env[key];
  const environment = new Environment();
  try {
    delete process.env[key];
    expect(environment.get(key, "first")).toBe("first");
    process.env[key] = "external";
    expect(environment.get(key, "second")).toBe("second");
    environment.clearCache();
    expect(environment.get(key)).toBe("external");
    environment.set(key, 12);
    expect(environment.get(key)).toBe("12");
  } finally {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  }
});

// spec/core/capabilityStrategies.md, "Story: Select the first available implementation of each capability"
it("selects capabilities in order and retains fallback availability", async () => {
  const runtime = createRuntime();
  const desktop = new UnavailableCapabilityRouter("desktop", "offline");
  const mobile = new UnavailableCapabilityRouter("mobile", "missing");
  const fallback = new UnavailableCapabilityRouter("server", "unconfigured");
  const service = new RuntimeCapabilityService(runtime, {
    fallback,
    strategies: [
      { id: "desktop", environment: "desktop", fs: desktop.fs, availability: () => desktop.availability() },
      { id: "mobile", environment: "mobile", fs: mobile.fs, git: mobile.git, availability: () => mobile.availability() },
    ],
  });
  expect(service.environment).toBe("desktop");
  expect(service.fs).toBe(desktop.fs);
  expect(service.git).toBe(mobile.git);
  expect(await service.availability()).toEqual(await fallback.availability());
  service.setStrategies([]);
  expect(service.environment).toBe("server");
  expect(service.fs).toBe(fallback.fs);
});

// spec/core/sensitiveRequestAdapters.md, "Story: Resolve the correct connector while retaining registration order"
it("keeps the oldest matching channel adapter ahead of its fallback", () => {
  const registry = createSensitiveRequestDispatchRegistry();
  const channel: SensitiveRequestDeliveryAdapter = {
    target: "dm", supportsChannel: (id) => id === "inbox",
    deliver: () => Promise.resolve({ delivered: true, target: "dm" }),
  };
  const fallback: SensitiveRequestDeliveryAdapter = {
    ...channel,
    supportsChannel: (id) => id === "inbox" || id === "archive",
  };
  registry.register(channel);
  registry.register(fallback);
  registry.register(channel);
  expect(registry.list()).toEqual([channel, fallback]);
  expect(registry.get("dm")).toBe(fallback);
  expect(registry.resolve?.("dm", "inbox", undefined)).toBe(channel);
  expect(registry.resolve?.("dm", "elsewhere", undefined)).toBe(fallback);
  registry.unregister("dm");
  expect(registry.list()).toEqual([]);
});

// spec/core/internalActors.md, "Story: Keep an internal actor registered while any owner still uses it"
it("retains internal trust through one owner's repeated disposal but revokes the last reference", async () => {
  await actors.reset();
  onTestFinished(() => actors.reset());
  const register = { type: "register", runtime: "runtime1", actor: "actor1" } as const;
  expect(await actors.dispatch("app", register, "ExternalCaller")).toBe("refused");
  expect(await actors.dispatch("app", register, "ManagedRuntime")).toBe("accepted");
  expect(await actors.dispatch("app", register, "ManagedRuntime")).toBe("accepted");
  for (const token of [1, 1, 2]) {
    expect(await actors.dispatch("app", { type: "dispose", token }, "ManagedRuntime")).toBe("accepted");
    expect((await actors.observe("app")).trustedPairs).toEqual(token === 1 ? ["runtime1\0actor1"] : []);
  }
});

// spec/core/timingRegistry.md, "Story: Retain recent telemetry with explicit missing measurements"
it("keeps missing timings out of latency histograms without dropping their turns", () => {
  inferenceTimingRegistry.reset();
  try {
    const turn = {
      turnId: "first", traceId: null, label: "read", roomId: null, modelProvider: null, t0EpochMs: 0,
      closedAtEpochMs: null, totalMs: null, timeToFirstTokenMs: null, timeToFirstVisibleMs: null,
      timeToReplyMs: null, timeToResponseFinalizedMs: null, spans: [], marks: [], byName: {}, anomalies: [],
    };
    inferenceTimingRegistry.record(turn);
    inferenceTimingRegistry.record({ ...turn, turnId: "second", totalMs: 12 });
    expect(inferenceTimingRegistry.recentTurns(2).map((item) => item.totalMs)).toEqual([null, 12]);
    expect(inferenceTimingRegistry.recentTurns(1).map((item) => item.turnId)).toEqual(["second"]);
    expect(inferenceTimingRegistry.derivedSummaries().totalMs).toMatchObject({ count: 1, min: 12, max: 12 });
  } finally {
    inferenceTimingRegistry.reset();
  }
});

// spec/core/turnControllers.md, "Story: Observe lifecycle events without changing results"
it("isolates a failing listener and stops delivery after unsubscription", async () => {
  const turns = new TurnControllerRegistry();
  const seen: string[] = [];
  const remove = turns.onEvent(() => { throw new Error("observer failed"); });
  const unsubscribe = turns.onEvent((event) => seen.push(event.type));
  expect(await turns.runWith("room", () => Promise.resolve("reply"))).toBe("reply");
  expect(seen).toEqual(["started", "completed"]);
  expect(turns.hasActiveTurn("room")).toBe(false);
  remove();
  unsubscribe();
  await turns.runWith("room", () => Promise.resolve("again"));
  expect(seen).toEqual(["started", "completed"]);
});

// spec/core/responseFields.md, "Valid registration is first-wins and invalidates full-schema caches only when changed"
it("keeps response-handler field registry caches and __proto__ fields intact", async () => {
  const registry = new ResponseHandlerFieldRegistry();
  registry.register({ name: "__proto__", description: "proto field", schema: { type: "string" } });
  registry.register({ name: "reply", description: "reply field", schema: { type: "string" } });

  const listed = registry.list() as unknown as Array<{ name: string }>;
  listed.pop();
  expect(registry.list().map((field) => field.name)).toEqual(["__proto__", "reply"]);

  const schema = registry.composeSchema();
  expect(Object.hasOwn(schema.properties ?? {}, "__proto__")).toBe(true);
  expect(JSON.parse(JSON.stringify(schema)).properties).toHaveProperty("__proto__");
  delete schema.properties?.reply;
  schema.required?.pop();
  const nested = registry.composeSchema();
  (nested.properties?.reply as { type?: string }).type = "number";
  const again = registry.composeSchema();
  expect(again.required).toEqual(["__proto__", "reply"]);
  expect(Object.keys(again.properties ?? {})).toEqual(["__proto__", "reply"]);
  expect((again.properties?.reply as { type?: string }).type).toBe("string");
  expect(registry.composeSchemaSignature()).toBe(JSON.stringify(again));

  const dispatched = await registry.dispatch({
    rawParsed: {},
    runtime: {} as never,
    message: {} as never,
    state: {} as never,
    senderRole: "USER",
    turnSignal: new AbortController().signal,
  });
  expect(Object.hasOwn(dispatched.parsed, "__proto__")).toBe(true);
  expect((dispatched.parsed as Record<string, unknown>)["__proto__"]).toBe("");
  expect(dispatched.parsed.reply).toBe("");
});
