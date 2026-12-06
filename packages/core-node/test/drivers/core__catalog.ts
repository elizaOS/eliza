// spec/core/catalog.md, "Story: Discover and register first-party capabilities"; spec/core/catalog.md, "A valid runtime registration overrides its id and invalidates cached indexes"
import { type RegistryEntry } from "@elizaos/core";
import type { Driver, Options } from "../../gen/core__catalog.conformance.ts";
import type { Registry } from "../../gen/core__catalog.ts";
import { loadRegistryOrThrow, registerRegistryEntryOrThrow } from "../../src/catalog/registry.vibe";

const RUNTIME_ENTRIES_KEY = Symbol.for("elizaos.first-party-registry.runtime-entries");

interface Instance {
  readonly contributed: Record<string, number>;
  readonly versions: Map<string, number>;
  cached: boolean;
}

const instances = new Map<string, Instance>();
let activeKey: string | undefined;

function resetSlot(): void {
  Reflect.deleteProperty(globalThis, RUNTIME_ENTRIES_KEY);
}

function toCatalogId(id: string): string {
  return id === "" ? "id-empty" : `id-${Buffer.from(id).toString("hex")}`;
}

function makeValidEntry(id: string, version: number): RegistryEntry {
  const catalogId = toCatalogId(id);
  return {
    id: catalogId,
    name: `Plugin ${catalogId}`,
    description: `version:${version}`,
    kind: "plugin",
    subtype: "other",
    source: "bundled",
    npmName: `@elizaos/plugin-${catalogId}`,
    tags: [],
    config: {},
    render: { visible: true, pinTo: [], style: "card", group: "ai", actions: [] },
    resources: {},
    dependsOn: [],
    channels: [],
    shortIds: [],
  };
}

function makeInvalidEntry(id: string): RegistryEntry {
  return JSON.parse(JSON.stringify({ id, kind: "app", subtype: "tool" })) as RegistryEntry;
}

function switchTo(key: string): Instance {
  let inst = instances.get(key);
  if (inst === undefined) {
    inst = { contributed: {}, versions: new Map(), cached: false };
    instances.set(key, inst);
  }
  if (activeKey !== key) {
    resetSlot();
    for (const [id, version] of inst.versions) {
      registerRegistryEntryOrThrow(makeValidEntry(id, version));
    }
    if (inst.cached) loadRegistryOrThrow();
    activeKey = key;
  }
  return inst;
}

export const driver: Driver<Registry> = {
  reset() {
    instances.clear();
    activeKey = undefined;
    resetSlot();
  },
  dispatch(key, event) {
    const inst = switchTo(key);
    if (event.type === "load") {
      loadRegistryOrThrow();
      inst.cached = true;
      return "accepted";
    }
    try {
      registerRegistryEntryOrThrow(event.valid ? makeValidEntry(event.id, event.version) : makeInvalidEntry(event.id));
      inst.contributed[event.id] = event.version;
      inst.versions.set(event.id, event.version);
      inst.cached = false;
      return "accepted";
    } catch {
      return "refused";
    }
  },
  observe(key) {
    const inst = switchTo(key);
    const loaded = inst.cached ? loadRegistryOrThrow() : undefined;
    const contributed: Record<string, number> = {};
    for (const [id, version] of inst.versions) {
      const desc = loaded?.byId.get(toCatalogId(id))?.description;
      contributed[`$${id}`] = desc?.startsWith("version:") ? Number(desc.slice(8)) : version;
    }
    return {
      bundled: {},
      contributed,
      contributedIds: [...inst.versions.keys()].sort(),
      cached: inst.cached,
    };
  },
};

export const options: Options<Registry> = {
  keys: ["catalog"],
};
