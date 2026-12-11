// spec/calendar/managedFeed.md, "A purge drains preexisting writes for its grant before acknowledging local removal"; spec/calendar/managedFeed.md, "Story: Read the connected Calendar and keep its source information intact"
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import type { Driver, Options } from "../../gen/calendar__managedFeed.conformance.ts";
import type { Event, ManagedFeedCache, ManagedPurgePhase, ManagedReadPhase } from "../../gen/calendar__managedFeed.ts";
import {
  CacheStoreFailed, ManagedCalendarUnavailable, managedFeed,
  type FeedWindow, type ManagedCalendarBroker, type ManagedCacheStore, type ManagedFeed, type PurgeReceipt, type PurgeRefused,
} from "../../src/feed/index.vibe";
import type { CalendarEvent, CalendarFeed, CalendarSummary } from "../../src/model.vibe";
import { closeOptionalScope } from "./_calendar-screen-harness.ts";

const grantId = "grant-1";
const foreignGrantId = "grant-foreign";
const calendarId = "primary";
const accountId = "owner@example.com";
const windowRange: FeedWindow = { timeMin: "2030-03-01T00:00:00.000Z", timeMax: "2030-03-08T00:00:00.000Z", timeZone: "UTC" };

const source: CalendarSummary = {
  provider: "google", side: "owner", grantId, connectorAccountId: accountId, calendarId, accountEmail: accountId,
  summary: "Primary", description: null, primary: true, accessRole: "owner", timeZone: "UTC", selected: true, includeInFeed: true,
};

function makeEvent(id: string, eventGrant: string, eventCalendar: string): CalendarEvent {
  return {
    id, externalId: id, agentId: "agent", provider: "google", side: "owner", grantId: eventGrant, connectorAccountId: accountId,
    calendarId: eventCalendar, title: id, description: "", location: "", status: "confirmed",
    startAt: "2030-03-04T09:00:00.000Z", endAt: "2030-03-04T10:00:00.000Z", isAllDay: false, timezone: "UTC",
    htmlLink: null, conferenceLink: null, organizer: { self: true }, attendees: [], metadata: { etag: `etag-${id}` },
    syncedAt: "2030-03-01T00:00:00.000Z", updatedAt: "2030-03-01T00:00:00.000Z",
  };
}

const foreignEvent = makeEvent("foreign-event", foreignGrantId, "foreign");

interface PendingRead {
  readonly controller: AbortController;
  readonly brokerStarted: Deferred.Deferred<void>;
  readonly brokerGate: Deferred.Deferred<boolean>;
  readonly writeStarted: Deferred.Deferred<void>;
  readonly writeGate: Deferred.Deferred<boolean>;
  readonly fiber: Fiber.Fiber<CalendarFeed, unknown>;
}

interface PendingPurge {
  readonly removeStarted: Deferred.Deferred<void>;
  readonly removeGate: Deferred.Deferred<boolean>;
  readonly fiber: Fiber.Fiber<PurgeReceipt, PurgeRefused>;
}

let scope: Scope.Closeable | undefined;
let feed: ManagedFeed | undefined;
const stored = new Map<string, CalendarEvent>();
let readPhase: ManagedReadPhase = "ManagedReadIdle";
let purgePhase: ManagedPurgePhase = "ManagedPurgeIdle";
let cancelled = false;
let freshGeneration = false;
let successfulRead = false;
let activeRead: PendingRead | undefined;
let activePurge: PendingPurge | undefined;
let readSeq = 0;

function makeStore(): ManagedCacheStore {
  return {
    find: (eventId) => Effect.succeed(stored.get(eventId)),
    save: (events) => Effect.gen(function* () {
      const current = activeRead;
      if (current !== undefined) {
        yield* Deferred.succeed(current.writeStarted, undefined);
        const durable = yield* Deferred.await(current.writeGate);
        if (!durable) return yield* Effect.fail(new CacheStoreFailed({ reason: "write_failed" }));
      }
      for (const event of events) stored.set(event.id, event);
    }),
    eventsFor: (req) => Effect.succeed([...stored.values()].filter((e) =>
      e.provider === req.provider && e.side === req.side && e.grantId === req.grantId && e.connectorAccountId === req.connectorAccountId)),
    removeReminderPlans: () => Effect.void,
    removeProjection: (req) => Effect.gen(function* () {
      const current = activePurge;
      if (current !== undefined) {
        yield* Deferred.succeed(current.removeStarted, undefined);
        const durable = yield* Deferred.await(current.removeGate);
        if (!durable) return yield* Effect.fail(new CacheStoreFailed({ reason: "purge_failed" }));
      }
      let removed = 0;
      for (const [id, event] of [...stored.entries()]) {
        if (event.provider === req.provider && event.side === req.side && event.grantId === req.grantId && event.connectorAccountId === req.connectorAccountId) {
          stored.delete(id);
          removed += 1;
        }
      }
      return removed;
    }),
  };
}

function makeBroker(): ManagedCalendarBroker {
  return {
    acceptsGrant: (id) => id === grantId,
    sources: () => Effect.succeed([{ ...source, googleAccountId: accountId }]),
    feed: (_summary, win) => Effect.gen(function* () {
      const current = activeRead!;
      yield* Deferred.succeed(current.brokerStarted, undefined);
      const accepted = yield* Deferred.await(current.brokerGate);
      if (!accepted) return yield* Effect.fail(new ManagedCalendarUnavailable({ operation: "feed", stage: "http", httpStatus: 503 }));
      const eventId = freshGeneration ? `fresh-${++readSeq}` : "old-event";
      return {
        calendarId, events: [makeEvent(eventId, grantId, calendarId)], source: "synced" as const, state: "complete" as const,
        sources: [{ key: { provider: "google", side: "owner", grantId, connectorAccountId: accountId, calendarId }, summary: "Primary", accessRole: "owner", status: "fresh", syncedAt: "2030-03-01T00:00:00.000Z" }],
        timeMin: win.timeMin, timeMax: win.timeMax, syncedAt: "2030-03-01T00:00:00.000Z",
      };
    }),
    event: () => Effect.succeed(undefined),
    create: (target, fields) => Effect.succeed({ ...makeEvent(`created-${++readSeq}`, target.grantId, target.calendarId), title: fields.title }),
    change: (target, externalId, _revision, fields) => Effect.succeed({ ...makeEvent(externalId, target.grantId, target.calendarId), title: fields.title }),
  };
}

async function cleanup(): Promise<void> {
  if (activeRead !== undefined) {
    await Effect.runPromise(Deferred.succeed(activeRead.brokerGate, false));
    await Effect.runPromise(Deferred.succeed(activeRead.writeGate, false));
    await Effect.runPromise(Effect.ignore(Fiber.interrupt(activeRead.fiber)));
    activeRead = undefined;
  }
  if (activePurge !== undefined) {
    await Effect.runPromise(Deferred.succeed(activePurge.removeGate, false));
    await Effect.runPromise(Effect.ignore(Fiber.interrupt(activePurge.fiber)));
    activePurge = undefined;
  }
  await closeOptionalScope(scope);
  scope = undefined;
}

async function dispatch(event: Event): Promise<"accepted" | "refused"> {
  switch (event.type) {
    case "registerManagedRead": {
      if ((readPhase !== "ManagedReadIdle" && readPhase !== "ManagedReadSettled") || purgePhase === "ManagedPurgeDraining" || !event.permitAvailable) return "refused";
      const controller = new AbortController();
      const brokerStarted = await Effect.runPromise(Deferred.make<void>());
      const brokerGate = await Effect.runPromise(Deferred.make<boolean>());
      const writeStarted = await Effect.runPromise(Deferred.make<void>());
      const writeGate = await Effect.runPromise(Deferred.make<boolean>());
      const fiber = await Effect.runPromise(Effect.forkDetach(feed!.read(source, windowRange, controller.signal)));
      activeRead = { controller, brokerStarted, brokerGate, writeStarted, writeGate, fiber };
      freshGeneration = purgePhase === "ManagedPurgeCommitted";
      cancelled = false;
      successfulRead = false;
      readPhase = "ManagedBrokerReading";
      await Effect.runPromise(Deferred.await(brokerStarted));
      return "accepted";
    }
    case "receiveManagedFeed": {
      if (readPhase !== "ManagedBrokerReading" || activeRead === undefined) return "refused";
      const current = activeRead;
      await Effect.runPromise(Deferred.succeed(current.brokerGate, event.brokerAccepted));
      if (event.brokerAccepted && !cancelled) {
        await Effect.runPromise(Deferred.await(current.writeStarted));
        readPhase = "ManagedCacheWriting";
      } else {
        await Effect.runPromise(Effect.exit(Fiber.join(current.fiber)));
        activeRead = undefined;
        readPhase = "ManagedReadSettled";
      }
      return "accepted";
    }
    case "settleManagedWrite": {
      if (readPhase !== "ManagedCacheWriting" || activeRead === undefined) return "refused";
      const current = activeRead;
      await Effect.runPromise(Deferred.succeed(current.writeGate, event.durableCache));
      const outcome = await Effect.runPromise(Effect.exit(Fiber.join(current.fiber)));
      activeRead = undefined;
      readPhase = "ManagedReadSettled";
      successfulRead = Exit.isSuccess(outcome);
      return "accepted";
    }
    case "cancelManagedRead": {
      if ((readPhase !== "ManagedBrokerReading" && readPhase !== "ManagedCacheWriting") || cancelled || activeRead === undefined) return "refused";
      cancelled = true;
      activeRead.controller.abort();
      return "accepted";
    }
    case "requestManagedPurge": {
      if (purgePhase !== "ManagedPurgeIdle" && purgePhase !== "ManagedPurgeFailed") return "refused";
      if (!event.confirmed) {
        const refused = await Effect.runPromise(Effect.exit(feed!.purge({ provider: "google", side: "owner", grantId, connectorAccountId: accountId, confirmAction: false })));
        return Exit.isFailure(refused) ? "refused" : "accepted";
      }
      const removeStarted = await Effect.runPromise(Deferred.make<void>());
      const removeGate = await Effect.runPromise(Deferred.make<boolean>());
      const fiber = await Effect.runPromise(Effect.forkDetach(feed!.purge({ provider: "google", side: "owner", grantId, connectorAccountId: accountId, confirmAction: true })));
      activePurge = { removeStarted, removeGate, fiber };
      purgePhase = "ManagedPurgeDraining";
      return "accepted";
    }
    case "settleManagedPurge": {
      if (purgePhase !== "ManagedPurgeDraining" || readPhase === "ManagedBrokerReading" || readPhase === "ManagedCacheWriting" || activePurge === undefined) return "refused";
      const current = activePurge;
      await Effect.runPromise(Deferred.await(current.removeStarted));
      await Effect.runPromise(Deferred.succeed(current.removeGate, event.durableRemoval));
      const outcome = await Effect.runPromise(Effect.exit(Fiber.join(current.fiber)));
      activePurge = undefined;
      purgePhase = Exit.isSuccess(outcome) ? "ManagedPurgeCommitted" : "ManagedPurgeFailed";
      return "accepted";
    }
  }
}

export const driver: Driver<ManagedFeedCache> = {
  async reset() {
    await cleanup();
    stored.clear();
    stored.set(foreignEvent.id, foreignEvent);
    readPhase = "ManagedReadIdle";
    purgePhase = "ManagedPurgeIdle";
    cancelled = false;
    freshGeneration = false;
    successfulRead = false;
    readSeq = 0;
    scope = await Effect.runPromise(Scope.make());
    feed = await Effect.runPromise(Effect.provideService(managedFeed({ agentId: "agent", broker: makeBroker(), store: makeStore() }), Scope.Scope, scope));
  },
  dispatch: (_key, event) => dispatch(event),
  observe() {
    return {
      readPhase,
      purgePhase,
      cancelled,
      oldEntry: stored.has("old-event"),
      foreignEntry: stored.has(foreignEvent.id),
      freshGeneration,
      successfulRead,
    };
  },
};

export const options: Options<ManagedFeedCache> = {
  keys: ["grant-1"],
};
