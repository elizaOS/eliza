// spec/calendar/managedFeed.md, "A purge drains preexisting writes for its grant before acknowledging local removal"
import { Deferred, Effect, Exit, Fiber, Scope } from "effect"
import type { Driver } from "../../gen/calendar__managedFeed.conformance.ts"
import type { Event, ManagedFeedCache, ManagedPurgePhase, ManagedReadPhase } from "../../gen/calendar__managedFeed.ts"
import {
  CacheStoreFailed,
  CalendarWriteNotAccepted,
  ManagedCalendarUnavailable,
  managedFeed,
  type CalendarEvent,
  type CalendarFeed,
  type CalendarSummary,
  type FeedWindow,
  type ImportedSourceScope,
  type ManagedCacheStore,
  type ManagedCalendarBroker,
  type ManagedFeed,
} from "../../src/index.vibe"

const WINDOW: FeedWindow = {
  timeMin: "2030-03-04T08:00:00.000Z",
  timeMax: "2030-03-05T08:00:00.000Z",
  timeZone: "UTC",
}

const SYNCED_AT = "2030-03-04T07:00:00.000Z"

interface KeyHarness {
  readonly scope: Scope.Closeable
  readonly feed: ManagedFeed
  readonly grantId: string
  readonly foreignGrantId: string
  readonly source: CalendarSummary
  readonly rows: Map<string, CalendarEvent>
  readPhase: ManagedReadPhase
  purgePhase: ManagedPurgePhase
  cancelled: boolean
  freshGeneration: boolean
  successfulRead: boolean
  brokerGate: Deferred.Deferred<boolean> | undefined
  brokerReached: Deferred.Deferred<void> | undefined
  writeGate: Deferred.Deferred<boolean> | undefined
  writeReached: Deferred.Deferred<void> | undefined
  purgeGate: Deferred.Deferred<boolean> | undefined
  purgeReached: Deferred.Deferred<void> | undefined
  readController: AbortController | undefined
  readFiber: Fiber.Fiber<CalendarFeed, unknown> | undefined
  purgeFiber: Fiber.Fiber<unknown, unknown> | undefined
  readCounter: number
}

const harnesses = new Map<string, KeyHarness>()

function makeEvent(grantId: string, calendarId: string, id: string): CalendarEvent {
  return {
    id,
    externalId: id,
    agentId: "agent",
    provider: "google",
    side: "owner",
    calendarId,
    title: "Standup",
    description: "",
    location: "",
    status: "confirmed",
    startAt: "2030-03-04T10:00:00.000Z",
    endAt: "2030-03-04T10:30:00.000Z",
    isAllDay: false,
    timezone: "UTC",
    htmlLink: null,
    conferenceLink: null,
    organizer: null,
    attendees: [],
    metadata: {},
    syncedAt: SYNCED_AT,
    updatedAt: SYNCED_AT,
    grantId,
    connectorAccountId: grantId,
  }
}

async function createHarness(key: string): Promise<KeyHarness> {
  const grantId = `grant-${key}`
  const foreignGrantId = `foreign-${key}`
  const source: CalendarSummary = {
    provider: "google",
    side: "owner",
    grantId,
    connectorAccountId: grantId,
    calendarId: "work",
    accountEmail: null,
    summary: "Work",
    description: null,
    primary: true,
    accessRole: "owner",
    timeZone: "UTC",
    selected: true,
    includeInFeed: true,
  }
  const rows = new Map<string, CalendarEvent>([
    [`${foreignGrantId}:e0`, makeEvent(foreignGrantId, "work", `${foreignGrantId}:e0`)],
  ])
  const h: KeyHarness = {
    scope: await Effect.runPromise(Scope.make()),
    feed: undefined as unknown as ManagedFeed,
    grantId,
    foreignGrantId,
    source,
    rows,
    readPhase: "ManagedReadIdle",
    purgePhase: "ManagedPurgeIdle",
    cancelled: false,
    freshGeneration: false,
    successfulRead: false,
    brokerGate: undefined,
    brokerReached: undefined,
    writeGate: undefined,
    writeReached: undefined,
    purgeGate: undefined,
    purgeReached: undefined,
    readController: undefined,
    readFiber: undefined,
    purgeFiber: undefined,
    readCounter: 0,
  }
  const inScope = (ev: CalendarEvent, sc: ImportedSourceScope) =>
    ev.provider === sc.provider && ev.side === sc.side && ev.grantId === sc.grantId && ev.connectorAccountId === sc.connectorAccountId

  const broker: ManagedCalendarBroker = {
    acceptsGrant: (id) => id === grantId || id === foreignGrantId,
    sources: () => Effect.succeed([{ ...source, googleAccountId: "acct-1" }]),
    event: () => Effect.succeed(undefined),
    create: () => Effect.fail(new CalendarWriteNotAccepted({ failure: { code: "unsupported", message: "unused in driver", retryable: false } })),
    change: () => Effect.fail(new CalendarWriteNotAccepted({ failure: { code: "unsupported", message: "unused in driver", retryable: false } })),
    feed: () =>
      Effect.gen(function* () {
        if (h.brokerReached) yield* Deferred.succeed(h.brokerReached, undefined)
        const accepted = h.brokerGate ? yield* Deferred.await(h.brokerGate) : true
        if (!accepted) {
          return yield* Effect.fail(new ManagedCalendarUnavailable({ operation: "feed", stage: "http", httpStatus: 503 }))
        }
        h.readCounter += 1
        const id = `${grantId}:${h.freshGeneration ? "fresh" : "old"}:${h.readCounter}`
        const event = makeEvent(grantId, "work", id)
        return {
          calendarId: "work",
          events: [event],
          source: "synced",
          state: "complete",
          sources: [{ key: source, summary: "Work", accessRole: "owner", status: "fresh", syncedAt: SYNCED_AT }],
          timeMin: WINDOW.timeMin,
          timeMax: WINDOW.timeMax,
          syncedAt: SYNCED_AT,
        } satisfies CalendarFeed
      }),
  }

  const store: ManagedCacheStore = {
    find: (id) => Effect.sync(() => rows.get(id)),
    save: (events) =>
      Effect.gen(function* () {
        if (h.writeReached) yield* Deferred.succeed(h.writeReached, undefined)
        const durable = h.writeGate ? yield* Deferred.await(h.writeGate) : true
        if (!durable) {
          return yield* Effect.fail(new CacheStoreFailed({ reason: "disk full" }))
        }
        for (const ev of events) rows.set(ev.id, ev)
      }),
    eventsFor: (sc) => Effect.sync(() => [...rows.values()].filter((ev) => inScope(ev, sc))),
    removeReminderPlans: () => Effect.void,
    removeProjection: (sc) =>
      Effect.gen(function* () {
        if (h.purgeReached) yield* Deferred.succeed(h.purgeReached, undefined)
        const durable = h.purgeGate ? yield* Deferred.await(h.purgeGate) : true
        if (!durable) {
          return yield* Effect.fail(new CacheStoreFailed({ reason: "disk error" }))
        }
        const gone = [...rows.values()].filter((ev) => inScope(ev, sc))
        for (const ev of gone) rows.delete(ev.id)
        return gone.length
      }),
  }

  const built = await Effect.runPromise(Effect.provideService(managedFeed({ agentId: "agent", broker, store }), Scope.Scope, h.scope))
  ;(h as { feed: ManagedFeed }).feed = built
  harnesses.set(key, h)
  return h
}

async function getOrCreate(key: string): Promise<KeyHarness> {
  return harnesses.get(key) ?? createHarness(key)
}

async function resetAll(): Promise<void> {
  for (const h of harnesses.values()) {
    if (h.brokerGate) await Effect.runPromise(Deferred.succeed(h.brokerGate, false)).catch(() => undefined)
    if (h.writeGate) await Effect.runPromise(Deferred.succeed(h.writeGate, false)).catch(() => undefined)
    if (h.purgeGate) await Effect.runPromise(Deferred.succeed(h.purgeGate, false)).catch(() => undefined)
    if (h.readFiber) await Effect.runPromise(Fiber.interrupt(h.readFiber))
    if (h.purgeFiber) await Effect.runPromise(Fiber.interrupt(h.purgeFiber))
    await Effect.runPromise(Scope.close(h.scope, Exit.void))
  }
  harnesses.clear()
}

export const driver: Driver<ManagedFeedCache> & AsyncDisposable = {
  async reset() {
    await resetAll()
  },
  async dispatch(key: string, event: Event) {
    const h = await getOrCreate(key)
    const purgeScope: ImportedSourceScope = { provider: "google", side: "owner", grantId: h.grantId, connectorAccountId: h.grantId }
    if (event.type === "registerManagedRead") {
      if ((h.readPhase !== "ManagedReadIdle" && h.readPhase !== "ManagedReadSettled") || h.purgePhase === "ManagedPurgeDraining" || !event.permitAvailable) {
        return "refused"
      }
      h.brokerGate = await Effect.runPromise(Deferred.make<boolean>())
      h.brokerReached = await Effect.runPromise(Deferred.make<void>())
      h.writeGate = await Effect.runPromise(Deferred.make<boolean>())
      h.writeReached = await Effect.runPromise(Deferred.make<void>())
      h.readController = new AbortController()
      h.freshGeneration = h.purgePhase === "ManagedPurgeCommitted"
      h.cancelled = false
      h.successfulRead = false
      h.readFiber = Effect.runFork(h.feed.read(h.source, WINDOW, h.readController.signal))
      const started = await Effect.runPromise(
        Effect.race(
          Deferred.await(h.brokerReached).pipe(Effect.as("broker" as const)),
          Fiber.await(h.readFiber).pipe(Effect.as("done" as const)),
        ),
      )
      if (started === "done") {
        h.readFiber = undefined
        return "refused"
      }
      h.readPhase = "ManagedBrokerReading"
      return "accepted"
    }
    if (event.type === "cancelManagedRead") {
      if ((h.readPhase !== "ManagedBrokerReading" && h.readPhase !== "ManagedCacheWriting") || h.cancelled) return "refused"
      h.readController?.abort()
      h.cancelled = true
      return "accepted"
    }
    if (event.type === "receiveManagedFeed") {
      if (h.readPhase !== "ManagedBrokerReading" || !h.brokerGate || !h.readFiber) return "refused"
      await Effect.runPromise(Deferred.succeed(h.brokerGate, event.brokerAccepted))
      if (event.brokerAccepted && !h.cancelled) {
        const next = await Effect.runPromise(
          Effect.race(
            Deferred.await(h.writeReached!).pipe(Effect.as("writing" as const)),
            Fiber.await(h.readFiber).pipe(Effect.as("settled" as const)),
          ),
        )
        if (next === "writing") {
          h.readPhase = "ManagedCacheWriting"
        } else {
          h.readFiber = undefined
          h.readPhase = "ManagedReadSettled"
        }
      } else {
        await Effect.runPromise(Fiber.await(h.readFiber))
        h.readFiber = undefined
        h.readPhase = "ManagedReadSettled"
      }
      return "accepted"
    }
    if (event.type === "settleManagedWrite") {
      if (h.readPhase !== "ManagedCacheWriting" || !h.writeGate || !h.readFiber) return "refused"
      await Effect.runPromise(Deferred.succeed(h.writeGate, event.durableCache))
      const exit = await Effect.runPromise(Fiber.await(h.readFiber))
      h.readFiber = undefined
      h.readPhase = "ManagedReadSettled"
      h.successfulRead = Exit.isSuccess(exit)
      return "accepted"
    }
    if (event.type === "requestManagedPurge") {
      if (!event.confirmed) {
        const res = await Effect.runPromise(Effect.result(h.feed.purge({ ...purgeScope, confirmAction: false })))
        return res._tag === "Failure" ? "refused" : "accepted"
      }
      if (h.purgePhase !== "ManagedPurgeIdle" && h.purgePhase !== "ManagedPurgeFailed") return "refused"
      h.purgeGate = await Effect.runPromise(Deferred.make<boolean>())
      h.purgeReached = await Effect.runPromise(Deferred.make<void>())
      h.purgeFiber = Effect.runFork(h.feed.purge({ ...purgeScope, confirmAction: true }))
      await Effect.runPromise(Effect.yieldNow)
      h.purgePhase = "ManagedPurgeDraining"
      return "accepted"
    }
    if (h.purgePhase !== "ManagedPurgeDraining" || h.readPhase === "ManagedBrokerReading" || h.readPhase === "ManagedCacheWriting" || !h.purgeGate || !h.purgeFiber) {
      return "refused"
    }
    const reached = await Effect.runPromise(
      Effect.race(
        Deferred.await(h.purgeReached!).pipe(Effect.as("reached" as const)),
        Fiber.await(h.purgeFiber).pipe(Effect.as("done" as const)),
      ),
    )
    if (reached === "reached") {
      await Effect.runPromise(Deferred.succeed(h.purgeGate, event.durableRemoval))
    }
    const exit = await Effect.runPromise(Fiber.await(h.purgeFiber))
    h.purgeFiber = undefined
    h.purgePhase = Exit.isSuccess(exit) ? "ManagedPurgeCommitted" : "ManagedPurgeFailed"
    return "accepted"
  },
  async observe(key: string): Promise<ManagedFeedCache> {
    const h = await getOrCreate(key)
    const oldEntry = [...h.rows.values()].some((ev) => ev.grantId === h.grantId && ev.id.includes(":old:"))
    const foreignEntry = [...h.rows.values()].some((ev) => ev.grantId === h.foreignGrantId)
    return {
      readPhase: h.readPhase,
      purgePhase: h.purgePhase,
      cancelled: h.cancelled,
      oldEntry,
      foreignEntry,
      freshGeneration: h.freshGeneration,
      successfulRead: h.successfulRead,
    }
  },
  async [Symbol.asyncDispose]() {
    await resetAll()
  },
}

export const options = { keys: ["a", "b"] }
