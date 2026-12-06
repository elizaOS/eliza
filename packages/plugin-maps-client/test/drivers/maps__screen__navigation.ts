// spec/maps/screen/navigation.md, "Story: Plan a route"; spec/maps/screen/navigation.md, "Story: Navigate"; spec/maps/screen/navigation.md, "Story: Reroute"; spec/maps/screen/navigation.md, "Story: Keep guiding with the screen off"; spec/maps/screen/navigation.md, "Story: Hear the next instruction"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/maps__screen__navigation.conformance.ts";
import { MapsTrip } from "../../src/screen/index.vibe";
import { mapsStateDriver } from "./_maps-screen-harness.ts";

export const driver: Driver = mapsStateDriver(
  () => MapsTrip.machine(),
  Effect.gen(function* () { return yield* MapsTrip.Machine; }),
);

export const options: Options = { keys: ["a", "b"] };
