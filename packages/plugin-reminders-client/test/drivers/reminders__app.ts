// spec/reminders/app.md, "Story: Organize reminders across smart views and custom lists"; spec/reminders/app.md, "Story: Create, update, flag, move, complete and delete reminders with Undo"; spec/reminders/app.md, "Story: Sync with the resident agent and recover across restarts"
import type { Driver, Options } from "../../gen/reminders__app.conformance.ts"
import type { Effect as AppEffect, Event, Reminders } from "../../gen/reminders__app.ts"
import { RemindersScreen } from "../../src/index.vibe"
import { storedMachineDriver } from "../driver-harness.ts"

export const driver: Driver<Reminders> & AsyncDisposable = storedMachineDriver<Reminders, Event, AppEffect, RemindersScreen.Machine, unknown>(
  RemindersScreen.Machine,
  RemindersScreen.stored,
)

export const options: Options<Reminders> = { keys: ["device-a", "device-b"] }
