// spec/calendar/screen/deletions.md, "Story: Undo a deletion before it is sent"; spec/calendar/screen/deletions.md, "A deletion is sent only when its window ended with its notice gone, when the owner leaves, when a newer one is confirmed, or when the owner sends one a restart paused, at the revision confirmed"
import type { Driver, Options } from "../../gen/calendar__screen__deletions.conformance.ts";
import type { Deletions } from "../../gen/calendar__screen__deletions.ts";
import { CalendarDeletions } from "../../src/screen/machines.vibe";
import { createCalendarScreenDriver } from "./_calendar-screen-harness.ts";

const built = createCalendarScreenDriver(CalendarDeletions, ["deletions-a", "deletions-b"]);
export const driver: Driver<Deletions> = built.driver;
export const options: Options<Deletions> = built.options;
