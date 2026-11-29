// spec/calendar/mutationLedger.md, "Story: Run a reviewed Calendar change at most once and know what happened"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import type { Driver, Options } from "../../gen/calendar__mutationLedger.conformance.ts"
import type { ApprovalRow, AttemptRow, Event, MutationLedger } from "../../gen/calendar__mutationLedger.ts"
import {
  CalendarPreflightRefused,
  CalendarWriteNotAccepted,
  CalendarWriteUnconfirmed,
  calendarMutationLedger,
  type CalendarEvent,
  type CalendarMutationLedger,
  type CalendarMutationPort,
  type CalendarMutationReceipt,
  type CalendarMutationRequest,
  type CalendarSourceKey,
} from "../../src/index.vibe"

interface Observed {
  readonly approval: ApprovalRow
  readonly attempt: AttemptRow
  readonly generation: number
  readonly token: number
  readonly reconciliationAttempt: boolean
  readonly ownerConfirmed: boolean
  readonly attemptReceipt: number
  readonly reconciledReceipt: boolean
}

type ExecuteOutcome = "applied" | "refused" | "unknown"

interface KeyHarness {
  readonly scope: Scope.Closeable
  readonly requestId: string
  readonly kvStore: KeyValueStore.KeyValueStore
  readonly kvLayer: Layer.Layer<KeyValueStore.KeyValueStore>
  ledger: CalendarMutationLedger
  activeGate: Deferred.Deferred<ExecuteOutcome> | undefined
  activeFiber: Fiber.Fiber<unknown, unknown> | undefined
}

const SOURCE: CalendarSourceKey = {
  provider: "google",
  side: "owner",
  grantId: "grant-1",
  connectorAccountId: "owner@example.com",
  calendarId: "primary",
}

const FIELDS = {
  title: "Dentist",
  description: "",
  location: "Main St",
  startAt: "2030-03-04T17:00:00.000Z",
  endAt: "2030-03-04T18:00:00.000Z",
  isAllDay: false,
  timeZone: "UTC",
}

const PAYLOAD = {
  action: "schedule_event" as const,
  account: "owner@example.com",
  source: SOURCE,
  fields: FIELDS,
  recurrence: null,
}

const EVENT: CalendarEvent = {
  id: "evt-1",
  externalId: "evt-1",
  agentId: "agent",
  provider: "google",
  side: "owner",
  calendarId: "primary",
  title: FIELDS.title,
  description: FIELDS.description,
  location: FIELDS.location,
  status: "confirmed",
  startAt: FIELDS.startAt,
  endAt: FIELDS.endAt,
  isAllDay: false,
  timezone: "UTC",
  htmlLink: null,
  conferenceLink: null,
  organizer: null,
  attendees: [],
  metadata: { etag: "e1" },
  syncedAt: "2030-01-01T00:00:00.000Z",
  updatedAt: "2030-01-01T00:00:00.000Z",
  connectorAccountId: "owner@example.com",
  grantId: "grant-1",
}

const VALID_RECEIPT: CalendarMutationReceipt = {
  operation: "schedule_event",
  source: SOURCE,
  eventId: "evt-1",
  providerVersion: "e1",
  event: EVENT,
  target: null,
  acceptedAt: EVENT.updatedAt,
}

const UNRELATED_RECEIPT: CalendarMutationReceipt = {
  ...VALID_RECEIPT,
  operation: "modify_event",
  eventId: "evt-other",
  event: { ...EVENT, id: "evt-other" },
}

const harnesses = new Map<string, KeyHarness>()

function requestFor(id: string): CalendarMutationRequest {
  return { id, digest: `digest:${id}`, payload: PAYLOAD }
}

async function getOrCreate(key: string): Promise<KeyHarness> {
  const existing = harnesses.get(key)
  if (existing) return existing
  const scope = await Effect.runPromise(Scope.make())
  const built = await Effect.runPromise(Layer.buildWithScope(KeyValueStore.layerMemory, scope))
  const kvStore = Context.get(built, KeyValueStore.KeyValueStore)
  const kvLayer = Layer.succeed(KeyValueStore.KeyValueStore, kvStore)
  const ledger = await Effect.runPromise(calendarMutationLedger())
  const h: KeyHarness = {
    scope,
    requestId: `req-${key}`,
    kvStore,
    kvLayer,
    ledger,
    activeGate: undefined,
    activeFiber: undefined,
  }
  harnesses.set(key, h)
  return h
}

async function inspectState(h: KeyHarness): Promise<MutationLedger> {
  if (h.activeFiber) {
    const raw = await Effect.runPromise(h.kvStore.get(`calendar.mutation.${encodeURIComponent(h.requestId)}.state`))
    if (raw) return JSON.parse(raw) as MutationLedger
  }
  const info = await Effect.runPromise(h.ledger.inspect(h.requestId).pipe(Effect.provide(h.kvLayer)))
  return info.state
}

async function resetAll(): Promise<void> {
  for (const h of harnesses.values()) {
    if (h.activeGate) {
      await Effect.runPromise(Deferred.succeed(h.activeGate, "refused")).catch(() => undefined)
      h.activeGate = undefined
    }
    if (h.activeFiber) {
      await Effect.runPromise(Fiber.interrupt(h.activeFiber))
      h.activeFiber = undefined
    }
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
    const before = await inspectState(h)
    if (event.type === "claim") {
      if ((before.approval !== "Approved" && before.approval !== "Retryable") || (before.attempt !== "Absent" && before.attempt !== "FailedRetryable")) return "refused"
      const started = await Effect.runPromise(Deferred.make<void>())
      const gate = await Effect.runPromise(Deferred.make<ExecuteOutcome>())
      const port: CalendarMutationPort = {
        preflight: () => Effect.succeed({ target: null }),
        execute: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            const verdict = yield* Deferred.await(gate)
            if (verdict === "refused") {
              return yield* Effect.fail(new CalendarWriteNotAccepted({ failure: { code: "rate_limited", message: "retry", retryable: true } }))
            }
            if (verdict === "unknown") {
              return yield* Effect.fail(new CalendarWriteUnconfirmed({ failure: { code: "timeout", message: "unknown", retryable: false } }))
            }
            return VALID_RECEIPT
          }),
      }
      h.activeGate = gate
      h.activeFiber = Effect.runFork(h.ledger.run(requestFor(h.requestId), port).pipe(Effect.provide(h.kvLayer)))
      const raced = await Effect.runPromise(
        Effect.race(
          Deferred.await(started).pipe(Effect.as("started" as const)),
          Fiber.await(h.activeFiber).pipe(Effect.as("finished" as const)),
        ),
      )
      if (raced === "finished") {
        h.activeGate = undefined
        h.activeFiber = undefined
        return "refused"
      }
      return "accepted"
    }
    if (event.type === "invalidateBeforeClaim") {
      if ((before.approval !== "Approved" && before.approval !== "Retryable") || (before.attempt !== "Absent" && before.attempt !== "FailedRetryable")) return "refused"
      const port: CalendarMutationPort = {
        preflight: () => Effect.fail(new CalendarPreflightRefused({ failure: { code: "expired", message: "invalidated", retryable: false } })),
        execute: () => Effect.succeed(VALID_RECEIPT),
      }
      const outcome = await Effect.runPromise(h.ledger.run(requestFor(h.requestId), port).pipe(Effect.provide(h.kvLayer)))
      return outcome.kind === "invalidated" ? "accepted" : "refused"
    }
    if (event.type === "recordReceipt") {
      if (event.token <= 0 || event.token > before.generation) return "refused"
      if (before.attempt === "Executing" && event.token === before.token && h.activeGate && h.activeFiber) {
        await Effect.runPromise(Deferred.succeed(h.activeGate, "applied"))
        await Effect.runPromise(Fiber.await(h.activeFiber))
        h.activeGate = undefined
        h.activeFiber = undefined
      }
      return "accepted"
    }
    if (event.type === "recordRefusal") {
      if (before.attempt !== "Executing" || !h.activeGate || !h.activeFiber) return "refused"
      await Effect.runPromise(Deferred.succeed(h.activeGate, "refused"))
      await Effect.runPromise(Fiber.await(h.activeFiber))
      h.activeGate = undefined
      h.activeFiber = undefined
      return "accepted"
    }
    if (event.type === "recordUnknown") {
      if (before.attempt !== "Executing" || !h.activeGate || !h.activeFiber) return "refused"
      await Effect.runPromise(Deferred.succeed(h.activeGate, "unknown"))
      await Effect.runPromise(Fiber.await(h.activeFiber))
      h.activeGate = undefined
      h.activeFiber = undefined
      return "accepted"
    }
    if (event.type === "restartAndInspect") {
      const stateKey = `calendar.mutation.${encodeURIComponent(h.requestId)}.state`
      const snapshotBeforeCrash = await Effect.runPromise(h.kvStore.get(stateKey))
      if (h.activeGate) {
        await Effect.runPromise(Deferred.succeed(h.activeGate, "unknown")).catch(() => undefined)
        h.activeGate = undefined
      }
      if (h.activeFiber) {
        await Effect.runPromise(Fiber.await(h.activeFiber))
        h.activeFiber = undefined
      }
      if (snapshotBeforeCrash !== undefined) {
        await Effect.runPromise(h.kvStore.set(stateKey, snapshotBeforeCrash))
      }
      h.ledger = await Effect.runPromise(calendarMutationLedger())
      await inspectState(h)
      return "accepted"
    }
    if (before.attempt !== "Ambiguous" || before.approval !== "ReconciliationRequired" || !before.reconciliationAttempt) {
      return "refused"
    }
    if (event.type === "confirmNonDelivery") {
      await Effect.runPromise(h.ledger.reconcile(h.requestId, { kind: "not_delivered" }).pipe(Effect.provide(h.kvLayer)))
      return "accepted"
    }
    if (event.type === "confirmWithoutReceipt") {
      await Effect.runPromise(h.ledger.reconcile(h.requestId, { kind: "owner_confirmed" }).pipe(Effect.provide(h.kvLayer)))
      return "accepted"
    }
    await Effect.runPromise(
      h.ledger.reconcile(h.requestId, { kind: "receipt", receipt: event.matchesOperation ? VALID_RECEIPT : UNRELATED_RECEIPT }).pipe(Effect.provide(h.kvLayer)),
    )
    return "accepted"
  },
  async observe(key: string): Promise<Observed> {
    const h = await getOrCreate(key)
    const state = await inspectState(h)
    return {
      approval: state.approval,
      attempt: state.attempt,
      generation: state.generation,
      token: state.token,
      reconciliationAttempt: state.reconciliationAttempt,
      ownerConfirmed: state.ownerConfirmed,
      attemptReceipt: state.attemptReceipt,
      reconciledReceipt: state.reconciledReceipt,
    }
  },
  async [Symbol.asyncDispose]() {
    await resetAll()
  },
}

export const options: Options<Observed> = {
  keys: ["a", "b"],
  view: (state: MutationLedger): Observed => ({
    approval: state.approval,
    attempt: state.attempt,
    generation: state.generation,
    token: state.token,
    reconciliationAttempt: state.reconciliationAttempt,
    ownerConfirmed: state.ownerConfirmed,
    attemptReceipt: state.attemptReceipt,
    reconciledReceipt: state.reconciledReceipt,
  }),
}
