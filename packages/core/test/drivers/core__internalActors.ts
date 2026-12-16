// spec/core/internalActors.md, "Story: Keep an internal actor registered while any owner still uses it"; spec/core/internalActors.md, "Each disposer removes only its own registration"
import type { Driver, Options } from "../../gen/core__internalActors.conformance.ts";
import type { InternalActors } from "../../gen/core__internalActors.ts";
import {
  attestDeliveryAudienceFromCanonicalRoomPromise,
  evaluateOwnerExclusiveDisclosure,
  registerRuntimeManagedInternalActor,
} from "../../src/security/trusted-delivery-audience.vibe";
import type { Memory } from "../../src/types/memory.vibe";
import { ChannelType, type UUID } from "../../src/types/primitives.vibe";
import type { IAgentRuntime } from "../../src/types/runtime.vibe";

interface Observed {
  readonly trustedPairs: readonly string[];
}

interface Instance {
  readonly runtimes: Map<string, IAgentRuntime>;
  readonly actors: Map<string, UUID>;
  readonly disposers: Map<number, () => void>;
  readonly seenPairs: Set<string>;
  nextToken: number;
  nextActorSeq: number;
}

const instances = new Map<string, Instance>();
const roomId: UUID = "00000000-0000-4000-8000-000000000901";
const NOW_MS = 1_000;

function instanceOf(key: string): Instance {
  const existing = instances.get(key);
  if (existing !== undefined) return existing;
  const created: Instance = {
    runtimes: new Map(),
    actors: new Map(),
    disposers: new Map(),
    seenPairs: new Set(),
    nextToken: 1,
    nextActorSeq: 1,
  };
  instances.set(key, created);
  return created;
}

function runtimeFor(inst: Instance, name: string): IAgentRuntime {
  const existing = inst.runtimes.get(name);
  if (existing !== undefined) return existing;
  const agentId: UUID = `00000000-0000-4000-8000-${String(inst.runtimes.size + 100).padStart(12, "0")}`;
  const host: Partial<IAgentRuntime> = {
    agentId,
    getRoom: () => Promise.resolve({ id: roomId, type: ChannelType.SELF, source: "internal", worldId: undefined }),
    getParticipantsForRoom: () => Promise.resolve([agentId, ...inst.actors.values()]),
    getWorld: () => Promise.resolve(null),
    getAllWorlds: () => Promise.resolve([]),
    getSetting: () => null,
  };
  const runtime = host as IAgentRuntime;
  inst.runtimes.set(name, runtime);
  return runtime;
}

function actorFor(inst: Instance, name: string): UUID {
  const existing = inst.actors.get(name);
  if (existing !== undefined) return existing;
  const created: UUID = `00000000-0000-4000-8000-${String(inst.nextActorSeq++ + 500).padStart(12, "0")}`;
  inst.actors.set(name, created);
  return created;
}

async function isTrusted(inst: Instance, runtimeName: string, actorName: string): Promise<boolean> {
  const runtime = inst.runtimes.get(runtimeName);
  const actor = inst.actors.get(actorName);
  if (!runtime || !actor) return false;
  const message: Memory = {
    id: "00000000-0000-4000-8000-000000000902",
    agentId: runtime.agentId,
    entityId: actor,
    roomId,
    content: { text: "probe" },
  };
  await attestDeliveryAudienceFromCanonicalRoomPromise(runtime, message, { nowMs: NOW_MS });
  const decision = evaluateOwnerExclusiveDisclosure(message, NOW_MS);
  return decision.allowed && decision.basis === "internal_agent_turn";
}

export const driver: Driver<Observed> = {
  reset() {
    for (const inst of instances.values()) {
      for (const dispose of inst.disposers.values()) dispose();
    }
    instances.clear();
  },
  dispatch(key, event, by) {
    if (by !== "ManagedRuntime") return "refused";
    const inst = instanceOf(key);
    if (event.type === "register") {
      if (event.runtime === "" || event.actor === "") return "refused";
      const runtime = runtimeFor(inst, event.runtime);
      const actor = actorFor(inst, event.actor);
      const dispose = registerRuntimeManagedInternalActor(runtime, actor);
      inst.disposers.set(inst.nextToken, dispose);
      inst.nextToken += 1;
      inst.seenPairs.add(`${event.runtime}\0${event.actor}`);
      return "accepted";
    }
    const dispose = inst.disposers.get(event.token);
    if (dispose !== undefined) {
      dispose();
      inst.disposers.delete(event.token);
    }
    return "accepted";
  },
  async observe(key) {
    const inst = instanceOf(key);
    const trustedPairs: string[] = [];
    for (const pair of inst.seenPairs) {
      const [runtimeName, actorName] = pair.split("\0");
      if (await isTrusted(inst, runtimeName, actorName)) trustedPairs.push(pair);
    }
    trustedPairs.sort();
    return { trustedPairs };
  },
};

export const options: Options<Observed> = {
  view: (state: InternalActors) => ({
    trustedPairs: [...new Set(state.registrations.map((entry) => `${entry.runtime}\0${entry.actor}`))].sort(),
  }),
};
