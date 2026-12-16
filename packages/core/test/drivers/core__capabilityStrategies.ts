// spec/core/capabilityStrategies.md, "Story: Select the first available implementation of each capability"; spec/core/capabilityStrategies.md, "Strategy order selects each capability while fallback owns availability"
import type { Driver, Options } from "../../gen/core__capabilityStrategies.conformance.ts";
import type { CapabilityReference, CapabilityStrategy as SpecStrategy, StrategyRouter } from "../../gen/core__capabilityStrategies.ts";
import type {
  CapabilityAvailability,
  CapabilityEnvironment,
  ElizaCapabilityRouter,
  FileCapability,
  GitCapability,
  LocalModelCapability,
  RemotePluginCapability,
  TerminalCapability,
} from "../../src/capabilities/protocol.vibe";
import {
  type CapabilityStrategy as RuntimeStrategy,
  RuntimeCapabilityService,
} from "../../src/services/runtime-capability-service.vibe";
import type { IAgentRuntime } from "../../src/types/runtime.vibe";

interface Observed {
  readonly environment: string;
  readonly availabilityOwner: number;
  readonly chosen: Readonly<Record<CapabilityName, number>>;
}

type CapabilityName = "fs" | "pty" | "git" | "model" | "plugin";

const refs = new WeakMap<object, number>();
const availabilityOwners = new WeakMap<object, number>();
const services = new Map<string, RuntimeCapabilityService>();

const dummyRuntime = {} as IAgentRuntime;

function makeCapability<T extends object>(reference: number): T {
  const token = { reference };
  refs.set(token, reference);
  return token as T;
}

function refOf(value: object | undefined): number {
  return value ? (refs.get(value) ?? 0) : 0;
}

function findRef(capabilities: readonly CapabilityReference[], capability: CapabilityName): number {
  return capabilities.find((entry) => entry.capability === capability)?.reference ?? 0;
}

function toEnvironment(env: string): CapabilityEnvironment {
  return env as CapabilityEnvironment;
}

function makeAvailability(ownerId: number): () => Promise<CapabilityAvailability> {
  const result = {
    environment: "unknown" as CapabilityEnvironment,
    available: false,
    capabilities: { fs: false, pty: false, git: false, model: false, plugin: false },
    reason: `owner:${ownerId}`,
  } satisfies CapabilityAvailability;
  availabilityOwners.set(result, ownerId);
  return () => Promise.resolve(result);
}

function toRuntimeStrategy(spec: SpecStrategy): RuntimeStrategy {
  const fsRef = findRef(spec.capabilities, "fs");
  const ptyRef = findRef(spec.capabilities, "pty");
  const gitRef = findRef(spec.capabilities, "git");
  const modelRef = findRef(spec.capabilities, "model");
  const pluginRef = findRef(spec.capabilities, "plugin");
  return {
    id: `strategy-${spec.id}`,
    environment: toEnvironment(spec.environment),
    availability: makeAvailability(spec.id),
    ...(fsRef !== 0 ? { fs: makeCapability<FileCapability>(fsRef) } : {}),
    ...(ptyRef !== 0 ? { pty: makeCapability<TerminalCapability>(ptyRef) } : {}),
    ...(gitRef !== 0 ? { git: makeCapability<GitCapability>(gitRef) } : {}),
    ...(modelRef !== 0 ? { model: makeCapability<LocalModelCapability>(modelRef) } : {}),
    ...(pluginRef !== 0 ? { plugin: makeCapability<RemotePluginCapability>(pluginRef) } : {}),
  };
}

function toFallbackRouter(spec: SpecStrategy): ElizaCapabilityRouter {
  return {
    environment: toEnvironment(spec.environment),
    availability: makeAvailability(spec.id),
    fs: makeCapability<FileCapability>(findRef(spec.capabilities, "fs")),
    pty: makeCapability<TerminalCapability>(findRef(spec.capabilities, "pty")),
    git: makeCapability<GitCapability>(findRef(spec.capabilities, "git")),
    model: makeCapability<LocalModelCapability>(findRef(spec.capabilities, "model")),
    plugin: makeCapability<RemotePluginCapability>(findRef(spec.capabilities, "plugin")),
  };
}

function serviceOf(key: string): RuntimeCapabilityService {
  const existing = services.get(key);
  if (existing !== undefined) return existing;
  const created = new RuntimeCapabilityService(dummyRuntime, {
    strategies: [],
    fallback: toFallbackRouter({ id: 0, environment: "unknown", capabilities: [] }),
  });
  services.set(key, created);
  return created;
}

function specChosen(state: StrategyRouter, capability: CapabilityName): number {
  const winner = state.strategies.find((strategy) => findRef(strategy.capabilities, capability) !== 0) ?? state.fallback;
  return findRef(winner.capabilities, capability);
}

export const driver: Driver<Observed> = {
  reset() {
    services.clear();
  },
  dispatch(key, event) {
    const service = serviceOf(key);
    if (event.type === "setStrategies") {
      service.setStrategies(event.strategies.map(toRuntimeStrategy));
    } else {
      service.setFallback(toFallbackRouter(event.fallback));
    }
    return "accepted";
  },
  async observe(key) {
    const service = serviceOf(key);
    const availability = await service.availability();
    return {
      environment: service.environment,
      availabilityOwner: availabilityOwners.get(availability) ?? 0,
      chosen: {
        fs: refOf(service.fs),
        pty: refOf(service.pty),
        git: refOf(service.git),
        model: refOf(service.model),
        plugin: refOf(service.plugin),
      },
    };
  },
};

export const options: Options<Observed> = {
  view: (state: StrategyRouter) => ({
    environment: state.strategies[0]?.environment ?? state.fallback.environment,
    availabilityOwner: state.fallback.id,
    chosen: {
      fs: specChosen(state, "fs"),
      pty: specChosen(state, "pty"),
      git: specChosen(state, "git"),
      model: specChosen(state, "model"),
      plugin: specChosen(state, "plugin"),
    },
  }),
};
