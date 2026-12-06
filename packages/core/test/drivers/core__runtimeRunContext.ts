// spec/core/runtimeRunContext.md, "Story: Keep runtime run context explicit"; spec/core/runtimeRunContext.md, "Starting a run replaces both fields, ending one clears both, and a lookup creates only the run ID"
import type { Driver, Options } from "../../gen/core__runtimeRunContext.conformance.ts";
import type { RuntimeRunContext } from "../../gen/core__runtimeRunContext.ts";
import { AgentRuntime } from "../../src/runtime.vibe";
import type { UUID } from "../../src/types/primitives.vibe";

interface Observed {
  readonly hasRun: boolean;
  readonly roomId: string;
}

interface Instance {
  readonly runtime: AgentRuntime;
  lastObservedRunId: string | undefined;
  roomId: string;
}

const instances = new Map<string, Instance>();
const roomUuidByLabel = new Map<string, UUID>();
const labelByRoomUuid = new Map<string, string>();
let nextRoomSeq = 1;

function roomUuidFor(label: string): UUID | undefined {
  if (label === "") return undefined;
  const existing = roomUuidByLabel.get(label);
  if (existing !== undefined) return existing;
  const created: UUID = `00000000-0000-4000-8000-${String(nextRoomSeq++).padStart(12, "0")}`;
  roomUuidByLabel.set(label, created);
  labelByRoomUuid.set(created, label);
  return created;
}

function instanceOf(key: string): Instance {
  const existing = instances.get(key);
  if (existing !== undefined) return existing;
  const runtime = new AgentRuntime({
    character: { name: `run-ctx-${key}`, bio: ["test"] },
  });
  const created: Instance = { runtime, lastObservedRunId: undefined, roomId: "" };
  instances.set(key, created);
  return created;
}

export const driver: Driver<Observed> = {
  reset() {
    instances.clear();
  },
  dispatch(key, event) {
    const inst = instanceOf(key);
    if (event.type === "startRun") {
      if (event.runId === "") return "refused";
      const room = roomUuidFor(event.roomId);
      const started = inst.runtime.startRun(room);
      inst.lastObservedRunId = started;
      inst.roomId = room ? (labelByRoomUuid.get(room) ?? "") : "";
      return "accepted";
    }
    if (event.type === "endRun") {
      inst.runtime.endRun();
      inst.lastObservedRunId = undefined;
      inst.roomId = "";
      return "accepted";
    }
    if (event.runId === "") return "refused";
    const prev = inst.lastObservedRunId;
    const current = inst.runtime.getCurrentRunId();
    if (prev !== undefined && current !== prev) {
      throw new Error(`getCurrentRunId changed active runId from ${prev} to ${current}`);
    }
    inst.lastObservedRunId = current;
    return "accepted";
  },
  observe(key) {
    const inst = instanceOf(key);
    return {
      hasRun: inst.lastObservedRunId !== undefined,
      roomId: inst.roomId,
    };
  },
};

export const options: Options<Observed> = {
  view: (state: RuntimeRunContext) => ({
    hasRun: state.runId !== "",
    roomId: state.roomId,
  }),
};
