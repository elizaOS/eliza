// spec/maps/screen/connection.md, "Story: Serve Maps through my cloud account"; spec/maps/screen/connection.md, "Story: See the map"; spec/maps/screen/connection.md, "Story: Use my location"
import { Effect, Exit, ManagedRuntime } from "effect";
import type { Driver, Options } from "../../gen/maps__screen__connection.conformance.ts";
import type { Connection } from "../../gen/maps__screen__connection.ts";
import { MapsConnection } from "../../src/screen/index.vibe";

type MachineRuntime = ManagedRuntime.ManagedRuntime<MapsConnection.Machine, never>;

const runtimes = new Map<string, MachineRuntime>();

function runtimeOf(key: string): MachineRuntime {
  const existing = runtimes.get(key);
  if (existing !== undefined) return existing;
  const created = ManagedRuntime.make(MapsConnection.machine());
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
        const machine = yield* MapsConnection.Machine;
        return yield* machine.send(event);
      }),
    );
    return Exit.isSuccess(result) ? "accepted" : "refused";
  },
  async receive(key, raw) {
    const result = await runtimeOf(key).runPromiseExit(
      Effect.gen(function* () {
        const machine = yield* MapsConnection.Machine;
        return yield* machine.receive(raw);
      }),
    );
    return Exit.isSuccess(result) ? "accepted" : "refused";
  },
  observe: (key): Promise<Connection> =>
    runtimeOf(key).runPromise(
      Effect.gen(function* () {
        const machine = yield* MapsConnection.Machine;
        return yield* machine.get();
      }),
    ),
};

export const options: Options = { keys: ["a", "b"] };
