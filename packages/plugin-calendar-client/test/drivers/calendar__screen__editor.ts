// spec/calendar/screen/editor.md, "Story: Write an event"; spec/calendar/screen/editor.md, "Story: Never create an event twice"; spec/calendar/screen/editor.md, "Story: Keep my draft through a restart"
import type { Driver, Options } from "../../gen/calendar__screen__editor.conformance.ts";
import type { Editor } from "../../gen/calendar__screen__editor.ts";
import { CalendarEditor } from "../../src/screen/machines.vibe";
import { createCalendarScreenDriver } from "./_calendar-screen-harness.ts";

const built = createCalendarScreenDriver(CalendarEditor, ["editor-a", "editor-b"]);
export const driver: Driver<Editor> = built.driver;
export const options: Options<Editor> = built.options;
