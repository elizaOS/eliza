// spec/maps/screen/credits.md, "Story: See the map for what I am looking at"; spec/maps/screen/credits.md, "Story: Show the right copyright for the map I am looking at"
import { Effect, Exit, ManagedRuntime } from "effect";
import type { Driver, Options } from "../../gen/maps__screen__credits.conformance.ts";
import type { Credits, Effect as CreditsEffect } from "../../gen/maps__screen__credits.ts";
import { MapsCredits } from "../../src/screen/index.vibe";

interface Held {
  readonly runtime: ManagedRuntime.ManagedRuntime<MapsCredits.Machine, never>;
  lastOut: readonly CreditsEffect[];
}

const held = new Map<string, Held>();

function heldOf(key: string): Held {
  const existing = held.get(key);
  if (existing !== undefined) return existing;
  const created: Held = { runtime: ManagedRuntime.make(MapsCredits.machine()), lastOut: [] };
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
        const machine = yield* MapsCredits.Machine;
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
        const machine = yield* MapsCredits.Machine;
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
  observe: (key): Promise<Credits> =>
    heldOf(key).runtime.runPromise(
      Effect.gen(function* () {
        const machine = yield* MapsCredits.Machine;
        return yield* machine.get();
      }),
    ),
  observeOutput: (key): readonly CreditsEffect[] => heldOf(key).lastOut,
};

export const options: Options = { keys: ["a", "b"] };
