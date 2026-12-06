// spec/calendar/mutationLedger.md, "The approval and attempt rows always describe the same stage"; spec/calendar/mutationLedger.md, "A restart quarantines an executing claim instead of retrying it"; spec/calendar/mutationLedger.md, "Reconciliation settles an ambiguous attempt from evidence or the owner's word"
import { Deferred, Effect, Fiber } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver, Options } from "../../gen/calendar__mutationLedger.conformance.ts";
import type { Event, MutationLedger } from "../../gen/calendar__mutationLedger.ts";
import {
  calendarMutationLedger, CalendarPreflightRefused, CalendarWriteNotAccepted, CalendarWriteUnconfirmed,
  type CalendarMutationLedger, type CalendarMutationOutcome, type CalendarMutationReceipt, type CalendarMutationRequest,
} from "../../src/mutations/ledger.vibe";

type Observed = Omit<MutationLedger, "refusedTokens">;

type ExecuteDecision = "receipt" | "refusal" | "unknown";

interface InFlight {
  readonly token: number;
  readonly decision: Deferred.Deferred<ExecuteDecision>;
  readonly fiber: Fiber.Fiber<CalendarMutationOutcome, unknown>;
}

const source = { provider: "google" as const, side: "owner" as const, grantId: "grant", connectorAccountId: "owner@example.com", calendarId: "primary" };
const foreignSource = { ...source, calendarId: "other" };
const fields = {
  title: "Dentist", description: "", location: "", startAt: "2030-03-04T09:00:00.000Z", endAt: "2030-03-04T10:00:00.000Z",
  isAllDay: false, timeZone: "UTC",
};
const eventRow = {
  id: "evt-1", externalId: "evt-1", agentId: "agent", provider: "google" as const, side: "owner" as const, calendarId: "primary",
  title: "Dentist", description: "", location: "", status: "confirmed" as const, startAt: fields.startAt, endAt: fields.endAt,
  isAllDay: false, timezone: "UTC", htmlLink: null, conferenceLink: null, organizer: { self: true }, attendees: [],
  metadata: { etag: "v1" }, syncedAt: "2030-03-01T00:00:00.000Z", updatedAt: "2030-03-01T00:00:00.000Z",
};
const validReceipt: CalendarMutationReceipt = {
  operation: "schedule_event", source, eventId: "evt-1", providerVersion: "v1", event: eventRow, target: null, acceptedAt: "2030-03-01T00:00:00.000Z",
};
const mismatchedReceipt: CalendarMutationReceipt = { ...validReceipt, source: foreignSource };

const requestOf = (key: string): CalendarMutationRequest => ({
  id: key, digest: `digest-${key}`, payload: { action: "schedule_event", account: "owner@example.com", source, fields, recurrence: null },
});
const stateKey = (key: string) => `calendar.mutation.${encodeURIComponent(key)}.state`;

const rows = new Map<string, string>();
let epoch = 0;
let ledger: CalendarMutationLedger | undefined;
const flights = new Map<string, InFlight>();

function storeServiceFor(activeEpoch: number): KeyValueStore.KeyValueStore {
  return KeyValueStore.makeStringOnly({
    get: (k) => Effect.succeed(rows.get(k)),
    set: (k, v) => Effect.sync(() => { if (activeEpoch === epoch) rows.set(k, v); }),
    remove: (k) => Effect.sync(() => { if (activeEpoch === epoch) rows.delete(k); }),
    clear: Effect.sync(() => { if (activeEpoch === epoch) rows.clear(); }),
    size: Effect.sync(() => rows.size),
    keys: Effect.sync(() => [...rows.keys()]),
  });
}

const runWithStore = <A, E>(activeEpoch: number, effect: Effect.Effect<A, E, KeyValueStore.KeyValueStore>) =>
  Effect.runPromise(Effect.provideService(effect, KeyValueStore.KeyValueStore, storeServiceFor(activeEpoch)));

function readStored(key: string): MutationLedger | undefined {
  const raw = rows.get(stateKey(key));
  return raw === undefined ? undefined : JSON.parse(raw) as MutationLedger;
}

const initialObserved: Observed = {
  approval: "Approved", attempt: "Absent", generation: 0, token: 0,
  reconciliationAttempt: false, ownerConfirmed: false, attemptReceipt: 0, reconciledReceipt: false,
};

function project(state: MutationLedger): Observed {
  const { refusedTokens: _refusedTokens, ...rest } = state;
  return rest;
}

async function currentState(key: string): Promise<MutationLedger> {
  if (flights.has(key)) return readStored(key) ?? { ...initialObserved, refusedTokens: [] };
  const inspected = await runWithStore(epoch, ledger!.inspect(key));
  return inspected.state;
}

async function claim(key: string): Promise<"accepted" | "refused"> {
  if (flights.has(key)) return "refused";
  const myEpoch = epoch;
  const started = await Effect.runPromise(Deferred.make<void>());
  const decision = await Effect.runPromise(Deferred.make<ExecuteDecision>());
  const fiber = await Effect.runPromise(Effect.forkDetach(Effect.provideService(ledger!.run(requestOf(key), {
    preflight: () => Effect.succeed({ target: null }),
    execute: () => Effect.gen(function* () {
      yield* Deferred.succeed(started, undefined);
      const chosen = yield* Deferred.await(decision);
      if (chosen === "receipt") return validReceipt;
      if (chosen === "refusal") return yield* Effect.fail(new CalendarWriteNotAccepted({ failure: { code: "REFUSED", message: "refused", retryable: true } }));
      return yield* Effect.fail(new CalendarWriteUnconfirmed({ failure: { code: "UNKNOWN", message: "unknown", retryable: false } }));
    }),
  }), KeyValueStore.KeyValueStore, storeServiceFor(myEpoch))));
  const entered = await Effect.runPromise(Effect.raceFirst(Deferred.await(started).pipe(Effect.as(true)), Fiber.join(fiber).pipe(Effect.as(false))));
  if (!entered) return "refused";
  const stored = readStored(key);
  flights.set(key, { token: stored?.token ?? 0, decision, fiber });
  return "accepted";
}

async function settleFlight(key: string, decision: ExecuteDecision): Promise<"accepted" | "refused"> {
  const held = flights.get(key);
  if (held === undefined) return "refused";
  flights.delete(key);
  await Effect.runPromise(Deferred.succeed(held.decision, decision));
  await Effect.runPromise(Fiber.join(held.fiber));
  return "accepted";
}

async function invalidate(key: string): Promise<"accepted" | "refused"> {
  if (flights.has(key)) return "refused";
  let called = false;
  await runWithStore(epoch, ledger!.run(requestOf(key), {
    preflight: () => {
      called = true;
      return Effect.fail(new CalendarPreflightRefused({ failure: { code: "INVALID", message: "invalid", retryable: false } }));
    },
    execute: () => Effect.succeed(validReceipt),
  }));
  return called ? "accepted" : "refused";
}

async function restart(key: string): Promise<"accepted"> {
  epoch += 1;
  const old = [...flights.values()];
  flights.clear();
  for (const held of old) {
    await Effect.runPromise(Deferred.succeed(held.decision, "unknown"));
    await Effect.runPromise(Effect.ignore(Fiber.interrupt(held.fiber)));
  }
  ledger = await Effect.runPromise(calendarMutationLedger());
  await runWithStore(epoch, ledger.inspect(key));
  return "accepted";
}

async function reconcile(key: string, evidence: Parameters<CalendarMutationLedger["reconcile"]>[1]): Promise<"accepted" | "refused"> {
  if (flights.has(key)) return "refused";
  const before = await runWithStore(epoch, ledger!.inspect(key));
  if (!before.awaitingReconciliation) return "refused";
  await runWithStore(epoch, ledger!.reconcile(key, evidence));
  return "accepted";
}

export const driver: Driver<Observed> = {
  async reset() {
    epoch += 1;
    const old = [...flights.values()];
    flights.clear();
    for (const held of old) {
      await Effect.runPromise(Deferred.succeed(held.decision, "unknown"));
      await Effect.runPromise(Effect.ignore(Fiber.interrupt(held.fiber)));
    }
    rows.clear();
    ledger = await Effect.runPromise(calendarMutationLedger());
  },
  async dispatch(key, event: Event) {
    switch (event.type) {
      case "claim":
        return claim(key);
      case "invalidateBeforeClaim":
        return invalidate(key);
      case "recordReceipt": {
        const state = await currentState(key);
        if (event.token <= 0 || event.token > state.generation) return "refused";
        const held = flights.get(key);
        if (held !== undefined && held.token === event.token) return settleFlight(key, "receipt");
        return "accepted";
      }
      case "recordRefusal":
        return settleFlight(key, "refusal");
      case "recordUnknown":
        return settleFlight(key, "unknown");
      case "restartAndInspect":
        return restart(key);
      case "confirmNonDelivery":
        return reconcile(key, { kind: "not_delivered" });
      case "confirmWithoutReceipt":
        return reconcile(key, { kind: "owner_confirmed" });
      case "reconcileReceipt":
        return reconcile(key, { kind: "receipt", receipt: event.matchesOperation ? validReceipt : mismatchedReceipt });
    }
  },
  async observe(key) {
    return project(await currentState(key));
  },
};

export const options: Options<Observed> = {
  keys: ["mutation-1"],
  view: project,
};
