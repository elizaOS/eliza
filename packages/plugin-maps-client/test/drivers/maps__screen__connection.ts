// spec/maps/screen/connection.md, "Story: Serve Maps through my cloud account"; spec/maps/screen/connection.md, "Story: See the map"; spec/maps/screen/connection.md, "Story: Use my location"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/maps__screen__connection.conformance.ts";
import { MapsConnection } from "../../src/screen/index.vibe";
import { mapsStateDriver } from "./_maps-screen-harness.ts";

export const driver: Driver = mapsStateDriver(
  () => MapsConnection.machine(),
  Effect.gen(function* () { return yield* MapsConnection.Machine; }),
);

export const options: Options = { keys: ["a", "b"] };
