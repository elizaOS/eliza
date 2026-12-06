// spec/calendar/screen/link.md, "Story: Link a Google calendar I can write to, and be told it is synced only when it is"; spec/calendar/screen/link.md, "Story: Disconnect Google from Calendar without leaving sync running"
import type { Driver, Options } from "../../gen/calendar__screen__link.conformance.ts";
import type { Link } from "../../gen/calendar__screen__link.ts";
import { CalendarLink } from "../../src/screen/machines.vibe";
import { createCalendarScreenDriver } from "./_calendar-screen-harness.ts";

const built = createCalendarScreenDriver(CalendarLink, ["link-a", "link-b"]);
export const driver: Driver<Link> = built.driver;
export const options: Options<Link> = built.options;
