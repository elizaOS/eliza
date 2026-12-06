// spec/calendar/screen/reminderReopen.md, "Story: Review reopening the selected reminder without an alert"; spec/calendar/screen/reminderReopen.md, "Confirm submits only the same reviewed reminder once"
import type { Driver, Options } from "../../gen/calendar__screen__reminderReopen.conformance.ts";
import type { Reopening } from "../../gen/calendar__screen__reminderReopen.ts";
import { CalendarReminderReopen } from "../../src/screen/machines.vibe";
import { createCalendarScreenDriver } from "./_calendar-screen-harness.ts";

const built = createCalendarScreenDriver(CalendarReminderReopen, ["reopen-a", "reopen-b"]);
export const driver: Driver<Reopening> = built.driver;
export const options: Options<Reopening> = built.options;
