// spec/maps/screen/navigation.md, "Story: Plan a route"; spec/maps/screen/navigation.md, "Story: Navigate"; spec/maps/screen/navigation.md, "Story: Reroute"; spec/maps/screen/navigation.md, "Story: Keep guiding with the screen off"; spec/maps/screen/navigation.md, "Story: Hear the next instruction"
import { Effect, Exit, ManagedRuntime } from "effect";
import type { Driver, Options } from "../../gen/maps__screen__navigation.conformance.ts";
import type { Trip } from "../../gen/maps__screen__navigation.ts";
import { MapsTrip } from "../../src/screen/index.vibe";

type MachineRuntime = ManagedRuntime.ManagedRuntime<MapsTrip.Machine, never>;

const runtimes = new Map<string, MachineRuntime>();

function runtimeOf(key: string): MachineRuntime {
  const existing = runtimes.get(key);
  if (existing !== undefined) return existing;
  const created = ManagedRuntime.make(MapsTrip.machine());
  runtimes.set(key, created);
  return created;
}

export const driver: Driver = {
  async reset() {
    const active = [...runtimes.values()];
    runtimes.clear();
    await Promise.all(active.map((runtime) => runtime.dispose()));
  },
  async dispatch(key, event) {
    const result = await runtimeOf(key).runPromiseExit(
      Effect.gen(function* () {
        const machine = yield* MapsTrip.Machine;
        return yield* machine.send(event);
      }),
    );
    return Exit.isSuccess(result) ? "accepted" : "refused";
  },
  async receive(key, raw) {
    const result = await runtimeOf(key).runPromiseExit(
      Effect.gen(function* () {
        const machine = yield* MapsTrip.Machine;
        return yield* machine.receive(raw);
      }),
    );
    return Exit.isSuccess(result) ? "accepted" : "refused";
  },
  observe: (key): Promise<Trip> =>
    runtimeOf(key).runPromise(
      Effect.gen(function* () {
        const machine = yield* MapsTrip.Machine;
        return yield* machine.get();
      }),
    ),
};

export const options: Options = { keys: ["a", "b"] };
