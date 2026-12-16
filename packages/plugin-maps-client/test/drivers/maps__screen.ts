// spec/maps/screen/index.md, "Story: Move between the screen's modes"; spec/maps/screen/index.md, "Story: Search for a place"; spec/maps/screen/index.md, "Story: Look at a place"; spec/maps/screen/index.md, "Story: Get directions"; spec/maps/screen/index.md, "Story: Navigate"; spec/maps/screen/index.md, "Story: Use my location"; spec/maps/screen/index.md, "Story: Keep guiding away from Maps"; spec/maps/screen/index.md, "Story: Connect through my cloud account"; spec/maps/screen/index.md, "Story: Come from a Calendar event"; spec/maps/screen/index.md, "Story: Let the agent help with Maps"; spec/maps/screen/index.md, "Story: Keep the trip's and the connection's rules"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/maps__screen.conformance.ts";
import { MapsScreen, mapsTimers } from "../../src/screen/index.vibe";
import { mapsOutputDriver } from "./_maps-screen-harness.ts";

export const driver: Driver = mapsOutputDriver(
  () => MapsScreen.machine(),
  Effect.gen(function* () { return yield* MapsScreen.Machine; }),
  mapsTimers,
);

export const options: Options = { keys: ["a", "b"] };
