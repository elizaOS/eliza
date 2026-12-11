// spec/clock/index.md, "Story: Move between Clock tabs and sheets"; spec/clock/index.md, "Story: Hear and prioritize ringing alerts"
import type { Driver, Options } from "../../gen/clock.conformance.ts"
import type { ClockView } from "../../gen/clock.ts"
import { ScreenMachine } from "@elizaos/plugin-clock-client"
import { createClockRuntimeDriver } from "./_clock-harness.ts"

const built = createClockRuntimeDriver(ScreenMachine.Machine, () => ScreenMachine.machine(), ["phone-a", "phone-b"])
export const driver: Driver<ClockView> & AsyncDisposable = built.driver
export const options: Options<ClockView> = built.options
