// spec/calendar/reviewedReads.md, "A named read opens Share for the owner's existing selected event"; spec/calendar/reviewedReads.md, "Story: Share only the exact current Calendar information I reviewed"
import { Deferred, Effect, Fiber, Layer, Scope } from "effect";
import type { Driver, Options } from "../../gen/calendar__reviewedReads.conformance.ts";
import type { Event, EventTarget, NamedRead, NamedRequest } from "../../gen/calendar__reviewedReads.ts";
import {
  CALENDAR_CAPABILITY, CALENDAR_NAMED_READ_CAPABILITY, executeNamedCalendarRead, ReviewedReadsMachine, reviewedReadsMachine,
  type NamedCalendarReadContext, type NamedCalendarReadProvider, type NamedReadOutcome,
} from "../../src/client/named-read.vibe";
import { closeOptionalScope } from "./_calendar-screen-harness.ts";

interface ProviderAnswer {
  readonly status: string;
  readonly result?: unknown;
  readonly feedComplete?: boolean;
}

interface ActiveShare {
  readonly ownerId: number;
  readonly requestId: number;
  readonly selected: EventTarget;
  readonly answer: Deferred.Deferred<ProviderAnswer>;
  readonly fiber: Fiber.Fiber<NamedReadOutcome, unknown>;
}

const noTarget: EventTarget = { sourceId: "", sourceVersion: 0, eventId: "", eventVersion: 0 };
const revisionHex = (version: number) => version.toString(16).padStart(64, "0");

let scope: Scope.Closeable | undefined;
let machine: ReviewedReadsMachine.Shape | undefined;
let active: ActiveShare | undefined;
let currentContext: NamedCalendarReadContext = { view: "calendar", sensitive: false, owner: "" };
const ownerByInternal = new Map<number, number>();
const versionByInternal = new Map<number, number>();

function contextOf(ownerId: number, request: NamedRequest): NamedCalendarReadContext {
  const validIds = request.target.sourceId !== "" && request.target.eventId !== "";
  const selectedObject = request.ownSelection && validIds
    ? {
      kind: "calendar-event",
      accountId: request.target.sourceId,
      sourceRevision: revisionHex(request.target.sourceVersion),
      id: request.target.eventId,
      revision: revisionHex(request.target.eventVersion),
    }
    : undefined;
  return {
    view: request.calendarView ? "calendar" : "home",
    sensitive: request.sensitive,
    owner: `owner-${ownerId}`,
    ...(selectedObject === undefined ? {} : { selectedObject }),
  };
}

function capabilitiesOf(request: NamedRequest): string[] {
  return [
    ...(request.namedCapability ? [CALENDAR_NAMED_READ_CAPABILITY] : []),
    ...(request.scopedCapability ? [CALENDAR_CAPABILITY] : []),
  ];
}

async function cleanup(): Promise<void> {
  if (active !== undefined) {
    await Effect.runPromise(Effect.ignore(Fiber.interrupt(active.fiber)));
    active = undefined;
  }
  await closeOptionalScope(scope);
  scope = undefined;
}

async function dispatch(event: Event): Promise<"accepted" | "refused"> {
  switch (event.type) {
    case "start": {
      if (active !== undefined || event.ownerId <= 0) return "refused";
      const started = await Effect.runPromise(Deferred.make<void>());
      const answer = await Effect.runPromise(Deferred.make<ProviderAnswer>());
      const ctx = contextOf(event.ownerId, event.request);
      currentContext = ctx;
      const provider: NamedCalendarReadProvider = {
        executeAgent: () => Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(answer)),
        cancelAgent: () => Effect.void,
      };
      const fiber = await Effect.runPromise(Effect.forkDetach(Effect.provideService(
        executeNamedCalendarRead(provider, { type: "calendar_named", action: "read", name: "Standup" }, "op-1", ctx, capabilitiesOf(event.request), () => currentContext),
        ReviewedReadsMachine,
        machine!,
      )));
      const entered = await Effect.runPromise(Effect.raceFirst(Deferred.await(started).pipe(Effect.as(true)), Effect.exit(Fiber.join(fiber)).pipe(Effect.as(false))));
      if (!entered) return "refused";
      const now = await Effect.runPromise(machine!.get());
      ownerByInternal.set(now.owner, event.ownerId);
      versionByInternal.set(now.selected.sourceVersion, event.request.target.sourceVersion);
      versionByInternal.set(now.selected.eventVersion, event.request.target.eventVersion);
      active = { ownerId: event.ownerId, requestId: now.requestId, selected: event.request.target, answer, fiber };
      return "accepted";
    }
    case "accept": {
      if (active === undefined || event.ownerId !== active.ownerId || event.requestId !== active.requestId) return "refused";
      const current = active;
      active = undefined;
      const validResult = event.target.sourceId !== "" && event.target.eventId !== "" && event.target.sourceVersion === current.selected.sourceVersion
        ? {
          version: 1,
          kind: "calendar_read_selected",
          sourceId: event.target.sourceId,
          eventId: event.target.eventId,
          revision: revisionHex(event.target.eventVersion),
          fields: {
            title: event.titleMatches ? "Standup" : "Other",
            description: "",
            location: "",
            start: "2030-03-04T09:00:00.000Z",
            end: "2030-03-04T10:00:00.000Z",
            timeZone: "UTC",
          },
        }
        : undefined;
      await Effect.runPromise(Deferred.succeed(current.answer, {
        status: event.applied ? "applied" : "cancelled",
        feedComplete: event.feedComplete,
        ...(validResult === undefined ? {} : { result: validResult }),
      }));
      await Effect.runPromise(Effect.exit(Fiber.join(current.fiber)));
      return "accepted";
    }
    case "cancel": {
      if (active === undefined) return "refused";
      const current = active;
      active = undefined;
      await Effect.runPromise(Fiber.interrupt(current.fiber));
      return "accepted";
    }
  }
}

function unmapTarget(target: EventTarget): EventTarget {
  if (target.sourceId === "" && target.eventId === "") return noTarget;
  return {
    sourceId: target.sourceId,
    sourceVersion: versionByInternal.get(target.sourceVersion) ?? target.sourceVersion,
    eventId: target.eventId,
    eventVersion: versionByInternal.get(target.eventVersion) ?? target.eventVersion,
  };
}

export const driver: Driver<NamedRead> = {
  async reset() {
    await cleanup();
    ownerByInternal.clear();
    versionByInternal.clear();
    currentContext = { view: "calendar", sensitive: false, owner: "" };
    scope = await Effect.runPromise(Scope.make());
    const ctx = await Effect.runPromise(Layer.buildWithScope(reviewedReadsMachine(), scope));
    machine = ctx.mapUnsafe.get(ReviewedReadsMachine.key) as ReviewedReadsMachine.Shape;
  },
  dispatch: (_key, event) => dispatch(event),
  async observe() {
    const raw = await Effect.runPromise(machine!.get());
    return {
      owner: raw.owner === 0 ? 0 : (ownerByInternal.get(raw.owner) ?? raw.owner),
      requestId: raw.requestId,
      selected: unmapTarget(raw.selected),
      delivered: unmapTarget(raw.delivered),
      phase: raw.phase,
    };
  },
};

export const options: Options<NamedRead> = {
  keys: ["session"],
};
