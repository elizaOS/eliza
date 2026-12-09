// spec/core/sensitiveRequestAdapters.md, "Story: Resolve the correct connector while retaining registration order"; spec/core/sensitiveRequestAdapters.md, "Each target holds one nonempty adapter list in registration order"
import type { Driver, Options } from "../../gen/core__sensitiveRequestAdapters.conformance.ts";
import type { AdapterRegistry } from "../../gen/core__sensitiveRequestAdapters.ts";
import {
  type DeliveryTarget,
  type SensitiveRequestDeliveryAdapter,
  SensitiveRequestDispatchRegistryService,
} from "../../src/sensitive-request-dispatch.vibe";
import type { IAgentRuntime } from "../../src/types/runtime.vibe";

interface ObservedAdapter {
  readonly objectId: number;
  readonly hasSupports: boolean;
}

interface Observed {
  readonly groups: readonly { readonly target: string; readonly adapters: readonly ObservedAdapter[] }[];
}

interface Instance {
  readonly service: SensitiveRequestDispatchRegistryService;
  readonly adaptersByKey: Map<string, SensitiveRequestDeliveryAdapter>;
  readonly metaByAdapter: WeakMap<SensitiveRequestDeliveryAdapter, ObservedAdapter>;
}

const dummyRuntime = {} as IAgentRuntime;
const instances = new Map<string, Instance>();

function instanceOf(key: string): Instance {
  const existing = instances.get(key);
  if (existing !== undefined) return existing;
  const created: Instance = {
    service: new SensitiveRequestDispatchRegistryService(dummyRuntime),
    adaptersByKey: new Map(),
    metaByAdapter: new WeakMap(),
  };
  instances.set(key, created);
  return created;
}

function adapterFor(inst: Instance, target: string, objectId: number, hasSupports: boolean): SensitiveRequestDeliveryAdapter {
  const cacheKey = `${target}\0${objectId}`;
  const existing = inst.adaptersByKey.get(cacheKey);
  if (existing !== undefined) return existing;
  const adapter: SensitiveRequestDeliveryAdapter = {
    target: target as DeliveryTarget,
    ...(hasSupports ? { supportsChannel: () => true } : {}),
    deliver: () => Promise.resolve({ delivered: true, target: target as DeliveryTarget }),
  };
  inst.adaptersByKey.set(cacheKey, adapter);
  inst.metaByAdapter.set(adapter, { objectId, hasSupports });
  return adapter;
}

export const driver: Driver<Observed> = {
  reset() {
    instances.clear();
  },
  async dispatch(key, event) {
    const inst = instanceOf(key);
    if (event.type === "register") {
      if (event.adapter.objectId <= 0) return "refused";
      const adapter = adapterFor(inst, event.target, event.adapter.objectId, event.adapter.hasSupports);
      inst.service.register(adapter);
      return "accepted";
    }
    if (event.type === "unregister") {
      inst.service.unregister(event.target as DeliveryTarget);
      return "accepted";
    }
    await inst.service.stop();
    return "accepted";
  },
  observe(key) {
    const inst = instanceOf(key);
    const grouped = new Map<string, ObservedAdapter[]>();
    for (const adapter of inst.service.list()) {
      const meta = inst.metaByAdapter.get(adapter);
      if (!meta) continue;
      const list = grouped.get(adapter.target) ?? [];
      list.push(meta);
      grouped.set(adapter.target, list);
    }
    return {
      groups: [...grouped.entries()].map(([target, adapters]) => ({ target, adapters })),
    };
  },
};

export const options: Options<Observed> = {
  view: (state: AdapterRegistry) => ({
    groups: state.groups.map((group) => ({
      target: group.target,
      adapters: group.adapters.map((adapter) => ({ objectId: adapter.objectId, hasSupports: adapter.hasSupports })),
    })),
  }),
};
