// spec/clock/timers.md, "Story: Run multiple countdown timers"
import type { Driver, Options } from "../../gen/clock__timers.conformance.ts"
import type { Timers } from "../../gen/clock__timers.ts"
import { createClockStoreDriver } from "./_clock-harness.ts"

const built = createClockStoreDriver((stores) => stores.timers, ["timers-a", "timers-b"])
export const driver: Driver<Timers> = built.driver
export const options: Options<Timers> = built.options
