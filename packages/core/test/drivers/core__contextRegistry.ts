// spec/core/contextRegistry.md, "Story: Register an internally consistent context graph"; spec/core/contextRegistry.md, "Graph validation precedes replacement of the live map"; spec/core/contextRegistry.md, "An empty subcontext can participate in a cycle"
import type { Driver } from "../../gen/core__contextRegistry.conformance.ts";
import type { ContextDefinition as ModelDefinition, ContextGate, ContextRegistry as ModelRegistry, RegistryResult } from "../../gen/core__contextRegistry.ts";
import { ContextRegistry, ContextRegistryError } from "../../src/runtime/context-registry.vibe";
import type { ContextDefinition, RoleGateRole } from "../../src/types/contexts.vibe";

interface Instance {
  readonly registry: ContextRegistry;
  readonly meta: Map<string, { readonly gate: ContextGate; readonly body: string }>;
  resultKind: RegistryResult;
  added: string[];
  skipped: string[];
}

const instances = new Map<string, Instance>();

function instanceOf(key: string): Instance {
  const existing = instances.get(key);
  if (existing !== undefined) return existing;
  const created: Instance = {
    registry: new ContextRegistry([]),
    meta: new Map(),
    resultKind: "RegistryIdle",
    added: [],
    skipped: [],
  };
  instances.set(key, created);
  return created;
}

const emptyGate: ContextGate = { present: false, roles: [], anyOf: [], allOf: [], noneOf: [], minimum: "" };

function toRuntimeDefinition(def: ModelDefinition): ContextDefinition {
  return {
    id: def.id,
    parents: [...def.parents],
    subcontexts: [...def.subcontexts],
    aliases: [...def.aliases],
    description: def.body,
    ...(def.gate.present ? {
      roleGate: {
        ...(def.gate.roles.length > 0 ? { roles: [...def.gate.roles] as RoleGateRole[] } : {}),
        ...(def.gate.anyOf.length > 0 ? { anyOf: [...def.gate.anyOf] as RoleGateRole[] } : {}),
        ...(def.gate.allOf.length > 0 ? { allOf: [...def.gate.allOf] as RoleGateRole[] } : {}),
        ...(def.gate.noneOf.length > 0 ? { noneOf: [...def.gate.noneOf] as RoleGateRole[] } : {}),
        ...(def.gate.minimum !== "" ? { minimum: def.gate.minimum as RoleGateRole } : {}),
      },
    } : {}),
  };
}

function classifyError(error: unknown): RegistryResult {
  const message = error instanceof ContextRegistryError ? error.message : String(error);
  if (message.startsWith("Duplicate context definition:")) return "DuplicateContext";
  if (message.includes("references unknown context")) return "UnknownContext";
  return "ContextCycle";
}

export const driver: Driver<ModelRegistry> = {
  reset() {
    instances.clear();
  },
  dispatch(key, event) {
    const inst = instanceOf(key);
    const defs = event.incoming.map(toRuntimeDefinition);
    try {
      if (event.idempotent) {
        const result = inst.registry.tryRegisterMany(defs);
        for (const item of event.incoming) {
          if (!inst.meta.has(item.id)) inst.meta.set(item.id, { gate: item.gate, body: item.body });
        }
        inst.resultKind = "RegistryUpdated";
        inst.added = [...result.added];
        inst.skipped = [...result.skipped];
      } else {
        inst.registry.registerMany(defs);
        for (const item of event.incoming) {
          inst.meta.set(item.id, { gate: item.gate, body: item.body });
        }
        inst.resultKind = "RegistryUpdated";
        inst.added = event.incoming.map((item) => item.id);
        inst.skipped = [];
      }
    } catch (error) {
      inst.resultKind = classifyError(error);
      inst.added = [];
      inst.skipped = [];
    }
    return "accepted";
  },
  observe(key) {
    const inst = instanceOf(key);
    const definitions: ModelDefinition[] = inst.registry.list().map((def) => {
      const stored = inst.meta.get(def.id);
      return {
        id: def.id,
        parents: [...(def.parents ?? [])],
        subcontexts: [...(def.subcontexts ?? [])],
        aliases: [...(def.aliases ?? [])],
        gate: stored?.gate ?? emptyGate,
        body: stored?.body ?? (def.description ?? ""),
      };
    });
    return {
      definitions,
      resultKind: inst.resultKind,
      added: [...inst.added],
      skipped: [...inst.skipped],
    };
  },
};
