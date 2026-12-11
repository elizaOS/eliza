// spec/clock/alarms.md, "Story: Manage my alarms"; spec/clock/alarms.md, "Story: Ring, snooze, dismiss, and recover alarms"
import type { Driver, Options } from "../../gen/clock__alarms.conformance.ts"
import type { Alarms } from "../../gen/clock__alarms.ts"
import { createClockStoreDriver } from "./_clock-harness.ts"

const built = createClockStoreDriver((stores) => stores.alarms, ["alarms-a", "alarms-b"])
export const driver: Driver<Alarms> = built.driver
export const options: Options<Alarms> = built.options
