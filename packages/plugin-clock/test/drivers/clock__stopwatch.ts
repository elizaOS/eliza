// spec/clock/stopwatch.md, "Story: Time laps with the stopwatch"
import { Layer } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import type { Driver, Options } from "../../gen/clock__stopwatch.conformance.ts"
import type { Stopwatch } from "../../gen/clock__stopwatch.ts"
import { StopwatchMachine } from "@elizaos/plugin-clock-client"
import { createClockRuntimeDriver } from "./_clock-harness.ts"

const built = createClockRuntimeDriver(
  StopwatchMachine.Machine,
  (key) => Layer.provide(StopwatchMachine.stored(`stopwatch:${key}`), KeyValueStore.layerMemory),
  ["sw-a", "sw-b"],
)
export const driver: Driver<Stopwatch> & AsyncDisposable = built.driver
export const options: Options<Stopwatch> = built.options
