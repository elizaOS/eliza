// spec/workflow/intents.md, "Story: Preserve the owner’s pending action across transport uncertainty"
import { Deferred, Effect, Fiber } from "effect";
import type { Driver } from "../../gen/workflow__intents.conformance.ts";
import type { Event, IntentResult, Intents } from "../../gen/workflow__intents.ts";
import {
  WorkflowIntentConflict, WorkflowIntentUnconfirmed, workflowIntentKey, workflowIntentStore,
  type WorkflowIntentArchive, type WorkflowIntentBackend, type WorkflowIntentOwner, type WorkflowIntentStore,
} from "../../src/index.vibe";

interface PendingRead {
  readonly gate: Deferred.Deferred<WorkflowIntentArchive, WorkflowIntentUnconfirmed>;
  readonly fiber: Fiber.Fiber<unknown, unknown>;
  readonly value: number;
}

interface EditMode {
  readonly landed: boolean;
  readonly acknowledged: boolean;
  readonly observerReturned: boolean;
}

interface Slot {
  owner: string;
  store: WorkflowIntentStore | undefined;
  itemKey: string;
  durable: WorkflowIntentArchive;
  revisions: Map<number, string>;
  stored: number;
  serial: number;
  cached: number;
  epoch: number;
  readEpoch: number;
  readValue: number;
  pendingGate: Deferred.Deferred<WorkflowIntentArchive, WorkflowIntentUnconfirmed> | undefined;
  pendingRead: PendingRead | undefined;
  editMode: EditMode;
  result: IntentResult;
}

const slots = new Map<string, Slot>();

function parseOwner(raw: string): WorkflowIntentOwner {
  const [origin = "origin", ownerId = "owner", agentId = raw] = raw.split("|");
  return { origin, ownerId, agentId };
}

function slotOf(key: string): Slot {
  const existing = slots.get(key);
  if (existing !== undefined) return existing;
  const fresh: Slot = {
    owner: "",
    store: undefined,
    itemKey: "",
    durable: { entries: {} },
    revisions: new Map(),
    stored: 0,
    serial: 0,
    cached: -1,
    epoch: 0,
    readEpoch: 0,
    readValue: 0,
    pendingGate: undefined,
    pendingRead: undefined,
    editMode: { landed: true, acknowledged: true, observerReturned: true },
    result: "NoIntentResult",
  };
  slots.set(key, fresh);
  return fresh;
}

function makeBackend(slot: Slot): WorkflowIntentBackend {
  return {
    read: () => Effect.gen(function* () {
      if (slot.pendingGate !== undefined) return yield* Deferred.await(slot.pendingGate);
      return slot.durable;
    }),
    edit: (update) => Effect.gen(function* () {
      const next = update(slot.durable);
      if (next instanceof WorkflowIntentConflict) return yield* Effect.fail(next);
      if (!slot.editMode.landed) return yield* Effect.fail(new WorkflowIntentUnconfirmed({ cause: "not-landed" }));
      slot.durable = next;
      const value = next.entries[slot.itemKey];
      if (value === undefined) {
        slot.stored = 0;
      } else {
        slot.serial += 1;
        slot.stored = slot.serial;
        slot.revisions.set(slot.serial, value);
      }
      if (!slot.editMode.acknowledged) return yield* Effect.fail(new WorkflowIntentUnconfirmed({ cause: "unacknowledged" }));
      return slot.durable;
    }),
  };
}

export const driver: Driver = {
  reset() {
    slots.clear();
  },
  async dispatch(key: string, event: Event, by?: unknown) {
    const slot = slotOf(key);
    const actor = typeof by === "string" ? by : "";
    switch (event.type) {
      case "openOwner": {
        if (slot.owner !== "" || actor === "") return "refused";
        const owner = parseOwner(actor);
        const backend = makeBackend(slot);
        const store = await Effect.runPromise(workflowIntentStore(owner, backend, {
          onChange: () => {
            if (!slot.editMode.observerReturned) throw new Error("observer failed");
          },
        }));
        slot.owner = actor;
        slot.store = store;
        slot.itemKey = store.key("item");
        return "accepted";
      }
      case "readArchive": {
        if (slot.owner === "" || slot.owner !== actor || slot.pendingRead !== undefined || slot.store === undefined) return "refused";
        const gate = await Effect.runPromise(Deferred.make<WorkflowIntentArchive, WorkflowIntentUnconfirmed>());
        slot.epoch += 1;
        slot.readEpoch = slot.epoch;
        slot.readValue = slot.stored;
        slot.pendingGate = gate;
        const fiber = Effect.runFork(Effect.result(slot.store.load()));
        slot.pendingRead = { gate, fiber, value: slot.stored };
        await Effect.runPromise(Effect.yieldNow);
        return "accepted";
      }
      case "completeRead": {
        if (slot.pendingRead === undefined) return "refused";
        const pending = slot.pendingRead;
        slot.pendingRead = undefined;
        slot.pendingGate = undefined;
        if (event.aborted) {
          await Effect.runPromise(Deferred.fail(pending.gate, new WorkflowIntentUnconfirmed({ cause: "aborted" })));
        } else if (!event.valid) {
          await Effect.runPromise(Deferred.succeed(pending.gate, { entries: { "foreign-owner-entry": "bad" } }));
        } else {
          const raw = pending.value === 0 ? undefined : slot.revisions.get(pending.value);
          await Effect.runPromise(Deferred.succeed(pending.gate, { entries: raw === undefined ? {} : { [slot.itemKey]: raw } }));
        }
        await Effect.runPromise(Fiber.join(pending.fiber));
        if (event.valid && !event.aborted && slot.readEpoch === slot.epoch) slot.cached = pending.value;
        return "accepted";
      }
      case "invalidateCache": {
        if (slot.store !== undefined) await Effect.runPromise(slot.store.invalidate());
        slot.epoch += 1;
        slot.cached = -1;
        return "accepted";
      }
      case "editArchive": {
        if (slot.owner === "" || slot.owner !== actor || slot.store === undefined) {
          if (slot.store !== undefined) {
            const foreignKey = workflowIntentKey(parseOwner(actor || "other|foreign|agent"), "item");
            await Effect.runPromise(Effect.result(slot.store.admit(foreignKey, { foreign: true })));
          }
          slot.result = "IntentOtherOwner";
          return "accepted";
        }
        slot.editMode = { landed: event.landed, acknowledged: event.acknowledged, observerReturned: event.observerReturned };
        const outcome = event.expected === 0
          ? await Effect.runPromise(Effect.result(slot.store.admit(slot.itemKey, { serial: slot.serial + 1 })))
          : await Effect.runPromise(Effect.result(slot.store.acknowledge(slot.itemKey, slot.revisions.get(event.expected) ?? `missing-${event.expected}`)));
        if (outcome._tag === "Failure") {
          const failure = outcome.failure;
          slot.epoch += 1;
          slot.cached = -1;
          slot.result = failure._tag === "WorkflowIntentConflict" ? "IntentConflict" : "IntentUnknown";
        } else {
          slot.epoch += 1;
          slot.cached = slot.stored;
          slot.result = event.observerReturned ? "IntentConfirmed" : "IntentObserverFailed";
        }
        return "accepted";
      }
    }
  },
  async observe(key: string): Promise<Intents> {
    const slot = slotOf(key);
    if (slot.store !== undefined) {
      const locked = await Effect.runPromise(slot.store.locked(slot.itemKey));
      const stale = await Effect.runPromise(slot.store.stale());
      if (locked !== (slot.cached !== 0)) throw new Error(`Intent store lock mismatch: ${String(locked)} vs cached=${slot.cached}`);
      if (stale !== (slot.cached === -1)) throw new Error(`Intent store stale mismatch: ${String(stale)} vs cached=${slot.cached}`);
    }
    return {
      owner: slot.owner,
      stored: slot.stored,
      serial: slot.serial,
      cached: slot.cached,
      epoch: slot.epoch,
      readEpoch: slot.readEpoch,
      readValue: slot.readValue,
      reading: slot.pendingRead !== undefined,
      result: slot.result,
    };
  },
};

export const options = { keys: ["a", "b"] };
