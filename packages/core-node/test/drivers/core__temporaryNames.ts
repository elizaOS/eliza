// spec/core/temporaryNames.md, "Story: Give concurrent publications distinct temporary paths"; spec/core/temporaryNames.md, "Every allocated name carries a never-repeated process ordinal"
import type { Driver } from "../../gen/core__temporaryNames.conformance.ts";
import type { TemporaryName, TemporaryNames } from "../../gen/core__temporaryNames.ts";
import { createTemporaryNameAllocator, type TemporaryNameAllocator } from "../../src/utils/atomic-json.vibe";

interface Instance {
  readonly allocator: TemporaryNameAllocator;
  readonly allocated: TemporaryName[];
}

const instances = new Map<string, Instance>();

function instanceOf(key: string): Instance {
  const existing = instances.get(key);
  if (existing !== undefined) return existing;
  const created: Instance = { allocator: createTemporaryNameAllocator(), allocated: [] };
  instances.set(key, created);
  return created;
}

function parseAllocated(target: string, full: string): TemporaryName {
  const prefix = `${target}.tmp-`;
  if (!full.startsWith(prefix)) throw new Error(`unexpected temporary path: ${full}`);
  const tail = full.slice(prefix.length);
  const parts = tail.split("-");
  const ordinal = Number(parts[parts.length - 1]);
  const clock = Number(parts[parts.length - 2]);
  const pid = Number(parts.slice(0, -2).join("-"));
  return { target, pid, clock, ordinal };
}

export const driver: Driver<TemporaryNames> = {
  reset() {
    instances.clear();
  },
  dispatch(key, event) {
    const inst = instanceOf(key);
    const full = inst.allocator.allocate(event.target, event.pid, event.clock);
    inst.allocated.push(parseAllocated(event.target, full));
    return "accepted";
  },
  observe(key) {
    const inst = instanceOf(key);
    return {
      sequence: inst.allocated.length,
      allocated: inst.allocated.map((entry) => ({ ...entry })),
    };
  },
};
