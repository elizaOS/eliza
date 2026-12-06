// spec/workflow/index.md, "Story: Recover one reviewed run across an interrupted reply"
import { Effect } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver } from "../../gen/workflow.conformance.ts";
import type { Event, JourneyPhase, WorkflowJourney } from "../../gen/workflow.ts";
import type { Intents } from "../../gen/workflow__intents.ts";
import { keyValueIntentBackend, workflowIntentStore, type WorkflowIntentStore } from "@elizaos/plugin-workflow-client";
import { workflowOwner } from "../../src/owner.auth.vibe";
import { openDriverService, type OpenedService } from "../support/service.ts";

interface JourneyState {
  phase: JourneyPhase;
  reviewedVersion: number;
  intentRevision: number;
  runId: number;
  store: WorkflowIntentStore | undefined;
  storedRaw: string | undefined;
  archive: Intents;
}

const emptyArchive: Intents = {
  owner: "", stored: 0, serial: 0, cached: -1, epoch: 0, readEpoch: 0, readValue: 0, reading: false, result: "NoIntentResult",
};

const journeys = new Map<string, JourneyState>();
let opened: Promise<OpenedService> | undefined;
let generation = 0;

const open = () => (opened ??= openDriverService());
const workflowId = (key: string) => `journey-${generation}-${key}`;
const owner = workflowOwner("owner");

function entry(key: string): JourneyState {
  const existing = journeys.get(key);
  if (existing !== undefined) return existing;
  const fresh: JourneyState = {
    phase: "NewWorkflowJourney",
    reviewedVersion: 0,
    intentRevision: 0,
    runId: 0,
    store: undefined,
    storedRaw: undefined,
    archive: { ...emptyArchive },
  };
  journeys.set(key, fresh);
  return fresh;
}

export const driver: Driver & AsyncDisposable = {
  reset() {
    generation += 1;
    journeys.clear();
  },
  async dispatch(key: string, event: Event) {
    const state = entry(key);
    const { service } = await open();
    const id = workflowId(key);
    switch (event.type) {
      case "reviewDefinition": {
        if (state.phase !== "NewWorkflowJourney") return "refused";
        const remote = await Effect.runPromise(
          service.admissionStep(id, { type: "defineWorkflow", typed: false, timed: false, scheduleMatches: false }, owner),
        );
        const intentOwner = { origin: "agent:conformance", ownerId: "owner", agentId: key };
        const store = await Effect.runPromise(Effect.provide(Effect.gen(function* () {
          const backend = yield* keyValueIntentBackend(`journey-${generation}-${key}:`);
          return yield* workflowIntentStore(intentOwner, backend);
        }), KeyValueStore.layerMemory));
        state.store = store;
        state.reviewedVersion = remote.version;
        state.archive = { ...emptyArchive, owner: "owner" };
        state.phase = "WorkflowReviewed";
        return "accepted";
      }
      case "retainIntent": {
        if (state.phase !== "WorkflowReviewed" || state.store === undefined) return "refused";
        const intentKey = state.store.key("run");
        const raw = await Effect.runPromise(state.store.admit(intentKey, { workflowId: id, version: state.reviewedVersion }));
        state.storedRaw = raw;
        state.intentRevision = state.archive.serial + 1;
        state.archive = {
          ...state.archive,
          stored: state.intentRevision,
          serial: state.intentRevision,
          cached: state.intentRevision,
          epoch: state.archive.epoch + 1,
          result: "IntentConfirmed",
        };
        state.phase = "IntentStored";
        return "accepted";
      }
      case "dispatchReviewed": {
        if (state.phase !== "IntentStored") return "refused";
        const remote = await Effect.runPromise(
          service.admissionStep(id, {
            type: "submitWorkflow", form: "ExactRequest", submission: "submission", expected: state.reviewedVersion, inputKey: "{}",
          }, owner),
        );
        state.runId = remote.replyRun;
        state.phase = "RequestCommitted";
        return "accepted";
      }
      case "loseReceipt": {
        if (state.phase !== "RequestCommitted") return "refused";
        await Effect.runPromise(service.admissionStep(id, { type: "loseRunReply" }, owner));
        state.phase = "RequestLost";
        return "accepted";
      }
      case "updateAfterDispatch": {
        if (state.phase !== "RequestLost") return "refused";
        await Effect.runPromise(service.admissionStep(id, { type: "editWorkflow" }, owner));
        return "accepted";
      }
      case "recoverReceipt": {
        if (state.phase !== "RequestLost") return "refused";
        await Effect.runPromise(service.admissionStep(id, { type: "readSubmission", submission: "submission" }, owner));
        state.phase = "RunRecovered";
        return "accepted";
      }
      case "acknowledgeIntent": {
        if (state.phase !== "RunRecovered" || state.store === undefined || state.storedRaw === undefined) return "refused";
        await Effect.runPromise(state.store.acknowledge(state.store.key("run"), state.storedRaw));
        state.storedRaw = undefined;
        state.archive = {
          ...state.archive,
          stored: 0,
          cached: 0,
          epoch: state.archive.epoch + 1,
          result: "IntentConfirmed",
        };
        state.phase = "IntentSettled";
        return "accepted";
      }
    }
  },
  async observe(key: string): Promise<WorkflowJourney> {
    const state = entry(key);
    const { service } = await open();
    const remote = await Effect.runPromise(service.admissionState(workflowId(key)));
    if (state.store !== undefined) {
      const locked = await Effect.runPromise(state.store.locked(state.store.key("run")));
      const expectedLocked = state.archive.cached !== 0;
      if (locked !== expectedLocked) throw new Error(`Intent lock diverged: ${String(locked)} vs ${String(expectedLocked)}`);
    }
    return {
      phase: state.phase,
      remote,
      archive: { ...state.archive },
      reviewedVersion: state.reviewedVersion,
      intentRevision: state.intentRevision,
      runId: state.runId,
    };
  },
  async [Symbol.asyncDispose]() {
    const done = opened;
    opened = undefined;
    if (done !== undefined) await (await done).close();
  },
};

export const options = { keys: ["a", "b"] };
