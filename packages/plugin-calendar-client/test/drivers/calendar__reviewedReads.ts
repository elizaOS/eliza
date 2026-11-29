// spec/calendar/reviewedReads.md, "A named read opens Share for the owner's existing selected event"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import type { Driver, Options } from "../../gen/calendar__reviewedReads.conformance.ts"
import type { Event, EventTarget, NamedRead, ReadPhase } from "../../gen/calendar__reviewedReads.ts"
import {
  CALENDAR_CAPABILITY,
  CALENDAR_NAMED_READ_CAPABILITY,
  ReviewedReadsMachine,
  executeNamedCalendarRead,
  reviewedReadsMachine,
  type NamedCalendarReadContext,
  type NamedCalendarReadProvider,
} from "../../src/index.vibe"

interface Observed {
  readonly phase: ReadPhase
  readonly requestId: number
  readonly selectedSourceId: string
  readonly selectedEventId: string
  readonly deliveredSourceId: string
  readonly deliveredEventId: string
}

interface AcceptAnswer {
  readonly target: EventTarget
  readonly applied: boolean
  readonly titleMatches: boolean
  readonly feedComplete: boolean
}

interface KeyHarness {
  readonly scope: Scope.Closeable
  readonly machineLayer: Layer.Layer<ReviewedReadsMachine>
  readonly machine: ReviewedReadsMachine.Shape
  activeOwner: number
  activeRequestId: number
  activeContext: NamedCalendarReadContext | undefined
  executeStarted: Deferred.Deferred<void> | undefined
  executeAnswer: Deferred.Deferred<AcceptAnswer> | undefined
  activeFiber: Fiber.Fiber<unknown, unknown> | undefined
}

const harnesses = new Map<string, KeyHarness>()

function revHex(version: number): string {
  return Math.max(0, version).toString(16).padStart(64, "0")
}

async function getOrCreate(key: string): Promise<KeyHarness> {
  const existing = harnesses.get(key)
  if (existing) return existing
  const scope = await Effect.runPromise(Scope.make())
  const machineLayer = reviewedReadsMachine()
  const ctx = await Effect.runPromise(Layer.buildWithScope(machineLayer, scope))
  const machine = Context.get(ctx, ReviewedReadsMachine)
  const h: KeyHarness = {
    scope,
    machineLayer: Layer.succeed(ReviewedReadsMachine, machine),
    machine,
    activeOwner: 0,
    activeRequestId: 0,
    activeContext: undefined,
    executeStarted: undefined,
    executeAnswer: undefined,
    activeFiber: undefined,
  }
  harnesses.set(key, h)
  return h
}

async function resetAll(): Promise<void> {
  for (const h of harnesses.values()) {
    if (h.activeFiber) await Effect.runPromise(Fiber.interrupt(h.activeFiber))
    await Effect.runPromise(Scope.close(h.scope, Exit.void))
  }
  harnesses.clear()
}

export const driver: Driver<Observed> & AsyncDisposable = {
  async reset() {
    await resetAll()
  },
  async dispatch(key: string, event: Event) {
    const h = await getOrCreate(key)
    const current = await Effect.runPromise(h.machine.get())
    if (event.type === "start") {
      if (current.phase === "Sharing" || event.ownerId <= 0) return "refused"
      const req = event.request
      const caps: string[] = []
      if (req.namedCapability) caps.push(CALENDAR_NAMED_READ_CAPABILITY)
      if (req.scopedCapability) caps.push(CALENDAR_CAPABILITY)
      const selectedObject = req.ownSelection && req.target.sourceId !== "" && req.target.eventId !== ""
        ? {
            kind: "calendar-event",
            accountId: req.target.sourceId,
            sourceRevision: revHex(req.target.sourceVersion),
            id: req.target.eventId,
            revision: revHex(req.target.eventVersion),
          }
        : undefined
      const context: NamedCalendarReadContext = {
        view: req.calendarView ? "calendar" : "notes",
        sensitive: req.sensitive,
        owner: `owner-${event.ownerId}`,
        ...(selectedObject ? { selectedObject } : {}),
      }
      const started = await Effect.runPromise(Deferred.make<void>())
      const answer = await Effect.runPromise(Deferred.make<AcceptAnswer>())
      const provider: NamedCalendarReadProvider = {
        executeAgent: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            const reply = yield* Deferred.await(answer)
            const record = {
              version: 1,
              kind: "calendar_read_selected",
              sourceId: reply.target.sourceId,
              eventId: reply.target.eventId,
              revision: revHex(reply.target.eventVersion),
              fields: {
                title: reply.titleMatches ? "Dentist" : "Unrelated",
                description: "",
                location: "",
                start: "2030-03-04T10:00:00.000Z",
                end: "2030-03-04T11:00:00.000Z",
                timeZone: "UTC",
              },
            }
            return {
              status: reply.applied ? "applied" : "denied",
              result: record,
              feedComplete: reply.feedComplete,
            }
          }),
        cancelAgent: () => Effect.void,
      }
      const validSpec = req.calendarView && !req.sensitive && req.namedCapability && req.scopedCapability && req.ownSelection && req.target.sourceId !== "" && req.target.eventId !== ""
      if (!validSpec) {
        await Effect.runPromise(
          Effect.result(
            executeNamedCalendarRead(
              provider,
              { type: "calendar_named", action: "read", name: "dentist" },
              `op-${current.requestId + 1}`,
              context,
              caps,
              () => context,
            ).pipe(Effect.provide(h.machineLayer)),
          ),
        )
        return "refused"
      }
      h.activeOwner = event.ownerId
      h.activeRequestId = current.requestId + 1
      h.activeContext = context
      h.executeStarted = started
      h.executeAnswer = answer
      h.activeFiber = Effect.runFork(
        executeNamedCalendarRead(
          provider,
          { type: "calendar_named", action: "read", name: "dentist" },
          `op-${h.activeRequestId}`,
          context,
          caps,
          () => h.activeContext ?? context,
        ).pipe(Effect.provide(h.machineLayer)),
      )
      await Effect.runPromise(Deferred.await(started))
      return "accepted"
    }
    if (event.type === "accept") {
      if (current.phase !== "Sharing" || event.ownerId !== h.activeOwner || event.requestId !== h.activeRequestId || !h.executeAnswer || !h.activeFiber) {
        return "refused"
      }
      await Effect.runPromise(
        Deferred.succeed(h.executeAnswer, {
          target: event.target,
          applied: event.applied,
          titleMatches: event.titleMatches,
          feedComplete: event.feedComplete,
        }),
      )
      await Effect.runPromise(Fiber.await(h.activeFiber))
      h.activeFiber = undefined
      h.executeAnswer = undefined
      h.executeStarted = undefined
      return "accepted"
    }
    if (current.phase !== "Sharing" || !h.activeFiber) return "refused"
    await Effect.runPromise(Fiber.interrupt(h.activeFiber))
    h.activeFiber = undefined
    h.executeAnswer = undefined
    h.executeStarted = undefined
    return "accepted"
  },
  async observe(key: string): Promise<Observed> {
    const h = await getOrCreate(key)
    const state = await Effect.runPromise(h.machine.get())
    return {
      phase: state.phase,
      requestId: state.requestId,
      selectedSourceId: state.selected.sourceId,
      selectedEventId: state.selected.eventId,
      deliveredSourceId: state.delivered.sourceId,
      deliveredEventId: state.delivered.eventId,
    }
  },
  async [Symbol.asyncDispose]() {
    await resetAll()
  },
}

export const options: Options<Observed> = {
  keys: ["a", "b"],
  view: (state: NamedRead): Observed => ({
    phase: state.phase,
    requestId: state.requestId,
    selectedSourceId: state.selected.sourceId,
    selectedEventId: state.selected.eventId,
    deliveredSourceId: state.delivered.sourceId,
    deliveredEventId: state.delivered.eventId,
  }),
}
