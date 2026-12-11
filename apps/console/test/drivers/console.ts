// spec/console/index.md, "Story: See each saved change reach my running agent"; spec/console/index.md, "The log keeps the newest 50 reports"; spec/console/index.md, "Restarting leads to Serving or Down"; spec/console/index.md, "Opening or reconnecting a tab shows the server's current link and recent reports"
import { Exit, Layer, ManagedRuntime } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver } from "../../gen/console.conformance.ts";
import type { Console } from "../../gen/console.ts";
import { consoleLayer, currentConsole, received } from "../../src/agent.vibe";

type ConsoleRuntime = ManagedRuntime.ManagedRuntime<Layer.Success<typeof consoleLayer>, Layer.Error<typeof consoleLayer>>;

const runtimes = new Map<string, ConsoleRuntime>();

function runtimeOf(key: string): ConsoleRuntime {
  const existing = runtimes.get(key);
  if (existing !== undefined) return existing;
  const created = ManagedRuntime.make(Layer.provide(consoleLayer, KeyValueStore.layerMemory));
  runtimes.set(key, created);
  return created;
}

export const driver: Driver<Console> = {
  async reset() {
    for (const runtime of runtimes.values()) await runtime.dispose();
    runtimes.clear();
  },
  async dispatch(key, event) {
    const exit = await runtimeOf(key).runPromiseExit(received(event));
    return Exit.isSuccess(exit) ? "accepted" : "refused";
  },
  async receive(key, input) {
    const exit = await runtimeOf(key).runPromiseExit(received(input));
    return Exit.isSuccess(exit) ? "accepted" : "refused";
  },
  observe: (key) => runtimeOf(key).runPromise(currentConsole()),
};
