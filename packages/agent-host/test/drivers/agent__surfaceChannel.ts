// spec/agent/surfaceChannel.md, "Story: Retire delivered page commands without repeating a possible effect"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/agent__surfaceChannel.conformance.ts";
import type { Channel, Settlement } from "../../gen/agent__surfaceChannel.ts";
import { openSurfaceChannel, type SurfaceChannel } from "../../src/tasks/surface-channel.vibe";
import { keyedOutputStore } from "../support/driver-harness.ts";

const store = keyedOutputStore<SurfaceChannel, Settlement>(() => Effect.runSync(openSurfaceChannel()));

export const driver: Driver<Channel> = {
  reset: store.reset,
  dispatch: async (key, event) => {
    const entry = store.forKey(key);
    const step = await entry.target.run(entry.target.step(event));
    entry.out = step?.out ?? [];
    return step === undefined ? "refused" : "accepted";
  },
  observe: (key) => {
    const entry = store.forKey(key);
    return entry.target.run(entry.target.state());
  },
  observeOutput: store.observeOutput,
};

export const options: Options<Channel> = { keys: ["a", "b"] };
