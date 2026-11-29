// spec/calendar/autoJoin.md, "Auto-join approval lifecycle joins only after owner approval or under all-policy"
import { Effect } from "effect"
import type { Driver } from "../../gen/calendar__autoJoin.conformance.ts"
import type { AutoJoinMachine, AutoJoinPolicy, Event } from "../../gen/calendar__autoJoin.ts"
import { CalendarService, type AutoJoinPolicyName, type CalendarEvent } from "../../src/index.vibe"

const NOW_MS = Date.parse("2030-03-04T09:00:00.000Z")

const policyWire: Readonly<Record<AutoJoinPolicy, AutoJoinPolicyName>> = {
  AutoJoinOff: "off",
  AutoJoinAsk: "ask",
  AutoJoinAll: "all",
}

let service = new CalendarService()

function buildEvent(key: string, hasMeetingLink: boolean, eventEnded: boolean): CalendarEvent {
  return {
    id: key,
    externalId: key,
    agentId: "agent",
    provider: "google",
    side: "owner",
    calendarId: "work",
    title: `Meeting ${key}`,
    description: "",
    location: "",
    status: "confirmed",
    startAt: eventEnded ? "2030-03-04T07:00:00.000Z" : "2030-03-04T10:00:00.000Z",
    endAt: eventEnded ? "2030-03-04T08:00:00.000Z" : "2030-03-04T10:30:00.000Z",
    isAllDay: false,
    timezone: "UTC",
    htmlLink: null,
    conferenceLink: hasMeetingLink ? "https://meet.google.com/abc-defg-hij" : null,
    organizer: null,
    attendees: [],
    metadata: {},
    syncedAt: "2030-03-04T08:00:00.000Z",
    updatedAt: "2030-03-04T08:00:00.000Z",
  }
}

export const driver: Driver = {
  reset() {
    service = new CalendarService()
    return Promise.resolve()
  },
  async dispatch(key: string, event: Event) {
    if (event.type === "armAutoJoin") {
      const calEvent = buildEvent(key, event.hasMeetingLink, event.eventEnded)
      const outcome = await Effect.runPromise(Effect.result(service.armAutoJoin(calEvent, policyWire[event.policy], NOW_MS)))
      if (outcome._tag === "Failure") return "refused"
      const expectedTasks = event.policy === "AutoJoinAsk" ? 2 : 1
      if (outcome.success.tasks.length !== expectedTasks) {
        throw new Error(`planned task count ${outcome.success.tasks.length} disagreed with policy ${event.policy}`)
      }
      return "accepted"
    }
    const outcome = await Effect.runPromise(Effect.result(service.stepAutoJoin(key, event)))
    return outcome._tag === "Success" ? "accepted" : "refused"
  },
  observe(key: string): Promise<AutoJoinMachine> {
    return Promise.resolve(service.getAutoJoinState(key))
  },
}

export const options = { keys: ["a", "b"] }
