// spec/calendar/screen/actions.md, "Story: Let the agent change my phone's calendar only through my reviews"; spec/calendar/screen/actions.md, "There is no direct path: the only way in is the owner's card on the bound screen"
import type { Driver, Options } from "../../gen/calendar__screen__actions.conformance.ts";
import type { Actions } from "../../gen/calendar__screen__actions.ts";
import { CalendarPhoneActions } from "../../src/screen/machines.vibe";
import { createCalendarPlainScreenDriver } from "./_calendar-screen-harness.ts";

const built = createCalendarPlainScreenDriver(CalendarPhoneActions, ["phone-a", "phone-b"]);
export const driver: Driver<Actions> = built.driver;
export const options: Options<Actions> = built.options;
