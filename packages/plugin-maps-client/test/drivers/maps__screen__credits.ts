// spec/maps/screen/credits.md, "Story: See the map for what I am looking at"; spec/maps/screen/credits.md, "Story: Show the right copyright for the map I am looking at"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/maps__screen__credits.conformance.ts";
import { MapsCredits } from "../../src/screen/index.vibe";
import { mapsOutputDriver } from "./_maps-screen-harness.ts";

export const driver: Driver = mapsOutputDriver(
  () => MapsCredits.machine(),
  Effect.gen(function* () { return yield* MapsCredits.Machine; }),
);

export const options: Options = { keys: ["a", "b"] };
