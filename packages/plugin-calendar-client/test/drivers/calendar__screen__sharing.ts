// spec/calendar/screen/sharing.md, "Story: Choose the calendars and see the answer before it is shared"; spec/calendar/screen/sharing.md, "The sheet offers the phone's calendars with none ticked, reads only the ticked ones, and shares only a free or busy answer it showed"
import type { Driver, Options } from "../../gen/calendar__screen__sharing.conformance.ts";
import type { Availability } from "../../gen/calendar__screen__sharing.ts";
import { CalendarSharing } from "../../src/screen/machines.vibe";
import { createCalendarPlainScreenDriver } from "./_calendar-screen-harness.ts";

const built = createCalendarPlainScreenDriver(CalendarSharing, ["sharing-a", "sharing-b"]);
export const driver: Driver<Availability> = built.driver;
export const options: Options<Availability> = built.options;
