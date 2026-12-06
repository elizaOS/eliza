// spec/reminders/alerts.md, "Story: Alert on due reminders and act from the banner"
import type { Driver, Options } from "../../gen/reminders__alerts.conformance.ts"
import type { AlertEffect, Alerts, Event } from "../../gen/reminders__alerts.ts"
import { ReminderAlerts } from "../../src/index.vibe"
import { storedMachineDriver } from "../driver-harness.ts"

export const driver: Driver<Alerts> & AsyncDisposable = storedMachineDriver<Alerts, Event, AlertEffect, ReminderAlerts.Machine, unknown>(
  ReminderAlerts.Machine,
  ReminderAlerts.stored,
)

export const options: Options<Alerts> = { keys: ["device-a", "device-b"] }
