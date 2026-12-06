// spec/maps/screen/index.md, "Story: Move between the screen's modes"; spec/maps/screen/index.md, "Story: Search for a place"; spec/maps/screen/index.md, "Story: Look at a place"; spec/maps/screen/index.md, "Story: Get directions"; spec/maps/screen/index.md, "Story: Navigate"; spec/maps/screen/index.md, "Story: Use my location"; spec/maps/screen/index.md, "Story: Keep guiding away from Maps"; spec/maps/screen/index.md, "Story: Connect through my cloud account"; spec/maps/screen/index.md, "Story: Come from a Calendar event"; spec/maps/screen/index.md, "Story: Let the agent help with Maps"; spec/maps/screen/index.md, "Story: Keep the trip's and the connection's rules"
import { Effect, Exit, ManagedRuntime } from "effect";
import type { Driver, Options } from "../../gen/maps__screen.conformance.ts";
import type { Effect as ScreenEffect, Maps } from "../../gen/maps__screen.ts";
import { MapsScreen, mapsTimers } from "../../src/screen/index.vibe";

interface Held {
  readonly runtime: ManagedRuntime.ManagedRuntime<MapsScreen.Machine, never>;
  lastOut: readonly ScreenEffect[];
}

const held = new Map<string, Held>();

function heldOf(key: string): Held {
  const existing = held.get(key);
  if (existing !== undefined) return existing;
  const created: Held = { runtime: ManagedRuntime.make(MapsScreen.machine()), lastOut: [] };
  held.set(key, created);
  return created;
}

export const driver: Driver = {
  async reset() {
    const active = [...held.values()];
    held.clear();
    await Promise.all(active.map((entry) => entry.runtime.dispose()));
  },
  async dispatch(key, event) {
    const entry = heldOf(key);
    const result = await entry.runtime.runPromiseExit(
      Effect.gen(function* () {
        const machine = yield* MapsScreen.Machine;
        return yield* machine.send(event);
      }),
    );
    if (Exit.isSuccess(result)) {
      entry.lastOut = result.value.out;
      return "accepted";
    }
    entry.lastOut = [];
    return "refused";
  },
  async receive(key, raw) {
    const entry = heldOf(key);
    const result = await entry.runtime.runPromiseExit(
      Effect.gen(function* () {
        const machine = yield* MapsScreen.Machine;
        return yield* machine.receive(raw);
      }),
    );
    if (Exit.isSuccess(result)) {
      entry.lastOut = result.value.out;
      return "accepted";
    }
    entry.lastOut = [];
    return "refused";
  },
  async observe(key): Promise<Maps> {
    const state = await heldOf(key).runtime.runPromise(
      Effect.gen(function* () {
        const machine = yield* MapsScreen.Machine;
        return yield* machine.get();
      }),
    );
    mapsTimers(state);
    return state;
  },
  observeOutput: (key): readonly ScreenEffect[] => heldOf(key).lastOut,
};

export const options: Options = { keys: ["a", "b"] };
