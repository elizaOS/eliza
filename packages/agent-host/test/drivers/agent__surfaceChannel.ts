// spec/agent/surfaceChannel.md, "Story: Retire delivered page commands without repeating a possible effect"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/agent__surfaceChannel.conformance.ts";
import type { Channel, Settlement } from "../../gen/agent__surfaceChannel.ts";
import { openSurfaceChannel, type SurfaceChannel } from "../../src/tasks/surface-channel.vibe";

interface Held {
  readonly channel: SurfaceChannel;
  out: readonly Settlement[];
}

const held = new Map<string, Held>();

const heldFor = (key: string): Held => {
  const found = held.get(key);
  if (found !== undefined) return found;
  const made: Held = { channel: Effect.runSync(openSurfaceChannel()), out: [] };
  held.set(key, made);
  return made;
};

export const driver: Driver<Channel> = {
  reset: () => { held.clear(); },
  dispatch: async (key, event) => {
    const entry = heldFor(key);
    const step = await entry.channel.run(entry.channel.step(event));
    entry.out = step?.out ?? [];
    return step === undefined ? "refused" : "accepted";
  },
  observe: (key) => {
    const entry = heldFor(key);
    return entry.channel.run(entry.channel.state());
  },
  observeOutput: (key) => heldFor(key).out,
};

export const options: Options<Channel> = { keys: ["a", "b"] };
