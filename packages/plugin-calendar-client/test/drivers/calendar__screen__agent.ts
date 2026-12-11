// spec/calendar/screen/agent.md, "Story: Approve what the agent changes"; spec/calendar/screen/agent.md, "Story: Know what the agent's change did"
import type { Driver, Options } from "../../gen/calendar__screen__agent.conformance.ts";
import type { AgentCalendar } from "../../gen/calendar__screen__agent.ts";
import { CalendarAgentChanges } from "../../src/screen/machines.vibe";
import { createCalendarAgentScreenDriver } from "./_calendar-screen-harness.ts";

const built = createCalendarAgentScreenDriver(CalendarAgentChanges, ["agent-a", "agent-b"]);
export const driver: Driver<AgentCalendar> = built.driver;
export const options: Options<AgentCalendar> = built.options;
