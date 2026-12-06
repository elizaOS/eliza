// spec/assistant/reminderPresentation.md, "Story: Carry an exact saved reminder to its delivery"
import type { Driver, Options } from "../../gen/assistant__reminderPresentation.conformance.ts";
import type { ReminderAuthority } from "../../gen/assistant__reminderPresentation.ts";
import { reminderPresentationAuthority } from "@elizaos/plugin-assistant-client";
import { assistantSessionDriver } from "./_assistant-harness.ts";

export const driver: Driver<ReminderAuthority> = assistantSessionDriver(reminderPresentationAuthority);
export const options: Options<ReminderAuthority> = { keys: ["pres-a", "pres-b"] };
