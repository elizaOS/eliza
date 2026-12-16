// spec/assistant/reminders.md, "Story: Create the reminder I asked for, and only that"
import type { Driver, Options } from "../../gen/assistant__reminders.conformance.ts";
import type { ReminderIntent } from "../../gen/assistant__reminders.ts";
import { reminderIntentSession } from "../../src/reminders.vibe";
import { assistantSessionDriver } from "./_assistant-harness.ts";

export const driver: Driver<ReminderIntent> = assistantSessionDriver(reminderIntentSession);
export const options: Options<ReminderIntent> = { keys: ["reminder-a", "reminder-b"] };
