// spec/files/sourceReferences.md, "Story: Keep a source link and reopen the exact document I reviewed"; spec/files/sourceReferences.md, "Reconciliation keeps live and restorable links, picker leases and covering tree grants"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/files__sourceReferences.conformance.ts";
import type { Event, SourceStore } from "../../gen/files__sourceReferences.ts";
import { sourceReferenceStore } from "../../src/documents/source-links.vibe";

type Store = Effect.Success<ReturnType<typeof sourceReferenceStore>>;

const stores = new Map<string, Store>();
const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work);

async function storeOf(key: string): Promise<Store> {
  const existing = stores.get(key);
  if (existing !== undefined) return existing;
  const made = await run(sourceReferenceStore());
  stores.set(key, made);
  return made;
}

async function send(key: string, event: Event): Promise<"accepted" | "refused"> {
  const store = await storeOf(key);
  const effect: Effect.Effect<unknown, unknown> = (() => {
    switch (event.type) {
      case "selectSource": return store.select(event.direct, event.tree);
      case "retainSource": return store.retain(event.exactBytes, event.hasRoom, event.committed);
      case "setKeepFacts": return store.setKeepFacts(event.savedLink, event.restorableLink, event.sameUriReference);
      case "forgetPicker": return store.forgetPicker();
      case "setSourceClock": return store.setClock(event.now);
      case "loseDirectGrant": return store.loseDirectGrant();
      case "reconcileSource": return store.reconcile(event.validKeep, event.committed);
      default: {
        const unreachable: never = event;
        return unreachable;
      }
    }
  })();
  return await run(effect.pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))));
}

export const driver: Driver<SourceStore> = {
  reset() {
    stores.clear();
  },
  dispatch: (key, event) => send(key, event),
  receive: async (key, raw) => await run((await storeOf(key)).receive(raw).pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const)))),
  observe: async (key) => await run((await storeOf(key)).state()),
};

export const options: Options<SourceStore> = {
  keys: ["a", "b"],
};
