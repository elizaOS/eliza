// spec/workflow/intents.md, "Story: Preserve the owner’s pending action across transport uncertainty"
import { Deferred, Effect, Exit, Fiber, Result } from "effect";
import type { Driver } from "../../gen/workflow__intents.conformance.ts";
import type { Event, IntentResult, Intents } from "../../gen/workflow__intents.ts";
import {
  workflowIntentKey,
  workflowIntentStore,
  WorkflowIntentConflict,
  WorkflowIntentUnconfirmed,
  type WorkflowIntentUnreadable,
  type WorkflowIntentArchive,
  type WorkflowIntentBackend,
  type WorkflowIntentOwner,
  type WorkflowIntentStore,
} from "../../src/index.vibe";

interface PendingRead {
  readonly deferred: Deferred.Deferred<WorkflowIntentArchive, WorkflowIntentUnconfirmed>;
  readonly fiber: Fiber.Fiber<Record<string, string>, WorkflowIntentUnconfirmed | WorkflowIntentUnreadable>;
  readonly snapshot: WorkflowIntentArchive;
  readonly readEpoch: number;
  readonly readValue: number;
}

class IntentHarness {
  private owner = "";
  private serial = 0;
  private epoch = 0;
  private readEpoch = 0;
  private readValue = 0;
  private cachedValue = -1;
  private result: IntentResult = "NoIntentResult";
  private entries: Record<string, string> = {};
  private store: WorkflowIntentStore | undefined;
  private slotKey = "";
  private pending: PendingRead | undefined;
  private nextEditMode: { landed: boolean; acknowledged: boolean; observerReturned: boolean } = {
    landed: true,
    acknowledged: true,
    observerReturned: true,
  };
  private observerThrew = false;

  private parseSerial(raw: string | undefined): number {
    if (raw === undefined) return 0;
    const parsed = JSON.parse(raw) as { serial?: unknown };
    return typeof parsed.serial === "number" ? parsed.serial : 0;
  }

  private storedSerial(): number {
    return this.slotKey === "" ? 0 : this.parseSerial(this.entries[this.slotKey]);
  }

  private rawFor(serial: number): string {
    if (this.slotKey !== "" && this.storedSerial() === serial && this.entries[this.slotKey] !== undefined) {
      return this.entries[this.slotKey];
    }
    return JSON.stringify({ serial, intentRevision: `synthetic-${serial}` });
  }

  private createStore(ownerId: string): Effect.Effect<WorkflowIntentStore> {
    const owner: WorkflowIntentOwner = { origin: "https://conformance.local", ownerId, agentId: "agent-1" };
    const backend: WorkflowIntentBackend = {
      read: () => {
        const current = this.pending;
        if (current === undefined) {
          return Effect.succeed({ entries: { ...this.entries } });
        }
        return Deferred.await(current.deferred);
      },
      edit: (update) =>
        Effect.suspend<WorkflowIntentArchive, WorkflowIntentUnconfirmed | WorkflowIntentConflict, never>(() => {
          const updated = update({ entries: { ...this.entries } });
          if (updated instanceof WorkflowIntentConflict) {
            return Effect.fail(updated);
          }
          const { landed, acknowledged } = this.nextEditMode;
          if (!landed) {
            return Effect.fail(new WorkflowIntentUnconfirmed({ cause: "not-landed" }));
          }
          this.entries = { ...updated.entries };
          if (!acknowledged) {
            return Effect.fail(new WorkflowIntentUnconfirmed({ cause: "unacknowledged" }));
          }
          return Effect.succeed({ entries: { ...this.entries } });
        }),
    };
    return workflowIntentStore(owner, backend, {
      onChange: () => {
        if (!this.nextEditMode.observerReturned) {
          this.observerThrew = true;
          throw new Error("observer failed");
        }
      },
    });
  }

  async dispatch(event: Event, by: string): Promise<"accepted" | "refused"> {
    if (event.type === "openOwner") {
      if (this.owner !== "" || by === "") return "refused";
      this.owner = by;
      this.store = await Effect.runPromise(this.createStore(by));
      this.slotKey = this.store.key("slot");
      return "accepted";
    }

    if (event.type === "readArchive") {
      if (this.owner === "" || this.owner !== by || this.pending !== undefined || this.store === undefined) {
        return "refused";
      }
      const deferred = Effect.runSync(Deferred.make<WorkflowIntentArchive, WorkflowIntentUnconfirmed>());
      const snapshot: WorkflowIntentArchive = { entries: { ...this.entries } };
      const readValue = this.storedSerial();
      this.epoch += 1;
      const readEpoch = this.epoch;
      this.readEpoch = readEpoch;
      this.readValue = readValue;
      const pending: PendingRead = {
        deferred,
        fiber: undefined as unknown as PendingRead["fiber"],
        snapshot,
        readEpoch,
        readValue,
      };
      this.pending = pending;
      const fiber = Effect.runFork(this.store.load());
      this.pending = { ...pending, fiber };
      await Effect.runPromise(Effect.yieldNow);
      return "accepted";
    }

    if (event.type === "completeRead") {
      if (this.pending === undefined || this.store === undefined) return "refused";
      const active = this.pending;
      this.pending = undefined;
      if (event.aborted) {
        await Effect.runPromise(Deferred.fail(active.deferred, new WorkflowIntentUnconfirmed({ cause: "aborted" })));
      } else if (!event.valid) {
        await Effect.runPromise(Deferred.succeed(active.deferred, { entries: { "foreign:bad": "corrupt" } }));
      } else {
        await Effect.runPromise(Deferred.succeed(active.deferred, active.snapshot));
      }
      const exit = await Effect.runPromise(Fiber.await(active.fiber));
      const staleNow = await Effect.runPromise(this.store.stale());
      if (event.valid && !event.aborted && active.readEpoch === this.epoch) {
        if (!Exit.isSuccess(exit) || staleNow) {
          throw new Error("workflowIntentStore failed to cache valid fresh read");
        }
        this.cachedValue = active.readValue;
      } else if (this.cachedValue === -1 && !staleNow) {
        throw new Error("workflowIntentStore updated cache from stale, invalid, or aborted read");
      }
      return "accepted";
    }

    if (event.type === "invalidateCache") {
      this.epoch += 1;
      this.cachedValue = -1;
      if (this.store !== undefined) {
        await Effect.runPromise(this.store.invalidate());
        const staleNow = await Effect.runPromise(this.store.stale());
        if (!staleNow) throw new Error("workflowIntentStore.invalidate did not mark cache stale");
      }
      return "accepted";
    }

    if (event.type === "editArchive") {
      if (this.owner === "" || this.owner !== by || this.store === undefined) {
        if (this.store !== undefined) {
          const foreignKey = workflowIntentKey({ origin: "https://conformance.local", ownerId: by || "other", agentId: "agent-1" }, "slot");
          const exit = await Effect.runPromise(Effect.exit(this.store.admit(foreignKey, { serial: this.serial + 1 })));
          if (!Exit.isFailure(exit)) {
            throw new Error("workflowIntentStore accepted foreign owner edit");
          }
        }
        this.result = "IntentOtherOwner";
        return "accepted";
      }

      const beforeStored = this.storedSerial();
      const willIncrement = event.expected === 0 && beforeStored === 0 && event.landed;
      const nextSerial = willIncrement ? this.serial + 1 : this.serial;
      this.nextEditMode = {
        landed: event.landed,
        acknowledged: event.acknowledged,
        observerReturned: event.observerReturned,
      };
      this.observerThrew = false;

      const op =
        event.expected === 0
          ? this.store.admit(this.slotKey, { serial: nextSerial })
          : this.store.acknowledge(this.slotKey, this.rawFor(event.expected));
      const outcome = await Effect.runPromise(Effect.result(op));

      if (Result.isFailure(outcome)) {
        const err = outcome.failure;
        if (err instanceof WorkflowIntentConflict) {
          this.epoch += 1;
          this.cachedValue = -1;
          this.result = "IntentConflict";
          return "accepted";
        }
        if (err instanceof WorkflowIntentUnconfirmed) {
          if (willIncrement) this.serial = nextSerial;
          this.epoch += 1;
          this.cachedValue = -1;
          this.result = "IntentUnknown";
          return "accepted";
        }
        throw new Error(`Unexpected intent edit failure: ${String(err)}`);
      }

      if (willIncrement) this.serial = nextSerial;
      this.epoch += 1;
      this.cachedValue = this.storedSerial();
      this.result = this.observerThrew ? "IntentObserverFailed" : "IntentConfirmed";
      return "accepted";
    }

    return "refused";
  }

  async observe(): Promise<Intents> {
    if (this.store !== undefined) {
      const staleNow = await Effect.runPromise(this.store.stale());
      const lockedNow = await Effect.runPromise(this.store.locked(this.slotKey));
      if (staleNow !== (this.cachedValue === -1)) {
        throw new Error(`stale mismatch: store=${String(staleNow)} expected=${String(this.cachedValue === -1)}`);
      }
      if (lockedNow !== (this.cachedValue !== 0)) {
        throw new Error(`locked mismatch: store=${String(lockedNow)} expected=${String(this.cachedValue !== 0)}`);
      }
    }
    return {
      owner: this.owner,
      stored: this.storedSerial(),
      serial: this.serial,
      cached: this.cachedValue,
      epoch: this.epoch,
      readEpoch: this.readEpoch,
      readValue: this.readValue,
      reading: this.pending !== undefined,
      result: this.result,
    };
  }
}

const harnesses = new Map<string, IntentHarness>();

function harness(key: string): IntentHarness {
  let found = harnesses.get(key);
  if (found === undefined) {
    found = new IntentHarness();
    harnesses.set(key, found);
  }
  return found;
}

export const driver: Driver = {
  reset() {
    harnesses.clear();
  },
  dispatch(key: string, event: Event, by?: unknown) {
    return harness(key).dispatch(event, typeof by === "string" ? by : "");
  },
  observe(key: string) {
    return harness(key).observe();
  },
};

export const options = { keys: ["a", "b"] };
