// spec/calendar/screen/index.md, "Story: See my days"; spec/calendar/screen/index.md, "Moving to another day asks each source it may read for that day, and keeps a source's rows only while they are for that day"
import type { Driver, Options } from "../../gen/calendar__screen.conformance.ts";
import type { Calendar } from "../../gen/calendar__screen.ts";
import { CalendarScreen } from "../../src/screen/machines.vibe";
import { createCalendarScreenDriver } from "./_calendar-screen-harness.ts";

const built = createCalendarScreenDriver(CalendarScreen, ["screen-a", "screen-b"]);
export const driver: Driver<Calendar> = built.driver;
export const options: Options<Calendar> = built.options;
