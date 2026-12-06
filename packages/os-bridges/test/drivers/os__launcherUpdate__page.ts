// spec/os/launcherUpdate/page.md, "Story: Open the launcher while an update is pending"; spec/os/launcherUpdate/page.md, "Story: Save my work before the launcher updates"; spec/os/launcherUpdate/page.md, "Story: Carry on after the update"
import { Effect, Exit, Layer, ManagedRuntime, Stream } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver, Options } from "../../gen/os__launcherUpdate__page.conformance.ts";
import type { Effect as PageEffect, Engaged, Event, Page, Settlement } from "../../gen/os__launcherUpdate__page.ts";
import type { Activity, Updates } from "../../gen/os__launcherUpdate.ts";
import type { LauncherUpdatePlugin } from "../../src/bridges/definitions/launcher-update.ts";
import {
  LauncherActivations,
  LauncherPageHost,
  LauncherPageMachine,
  LauncherUpdate,
  LauncherUpdateMachine,
  LauncherUpdatePage,
  carryLauncherPage,
  engagedOf,
  launcherActivations,
  phoneLauncherUpdates,
  readActivation,
} from "../../src/bridges/launcher-update.vibe";

const SETTLEMENT_WIRE: Readonly<Record<Settlement, string | undefined>> = {
  Gone: undefined,
  WasInstalled: "installed",
  WasCancelled: "cancelled",
  WasFailed: "failed",
  Unknown: "unrecognized",
};

function activityFor(engaged: Engaged): Activity {
  return {
    home: engaged.idle,
    open: false,
    typing: false,
    voice: engaged.voice,
    dialog: false,
    busy: engaged.connecting,
    recording: engaged.recording,
    front: engaged.idle,
    call: engaged.call,
    audio: engaged.idle,
  };
}

function sameEngaged(a: Engaged, b: Engaged): boolean {
  return a.voice === b.voice && a.connecting === b.connecting && a.call === b.call && a.recording === b.recording && a.idle === b.idle;
}

function makeSlot(key: string) {
  const state: {
    updateState: Record<string, unknown>;
    unreadable: boolean;
    saved: boolean;
    activity: Activity;
    lastOutcome: "accepted" | "refused" | undefined;
    lastOut: readonly PageEffect[];
  } = {
    updateState: { idle: true },
    unreadable: false,
    saved: true,
    activity: activityFor({ voice: false, connecting: false, call: false, recording: false, idle: true }),
    lastOutcome: undefined,
    lastOut: [],
  };

  const plugin: LauncherUpdatePlugin = {
    snapshot: () => Promise.resolve({}),
    checkForUpdate: () => Promise.resolve({}),
    installUpdate: () => Promise.resolve({}),
    updateState: () => (state.unreadable ? Promise.reject(new Error("unreadable")) : Promise.resolve(state.updateState)),
    activateUpdate: () => Promise.resolve(),
    continueUpdate: () => Promise.resolve(),
    openUpdatePermissionSettings: () => Promise.resolve({ status: "opened" }),
    addListener: () => Promise.resolve({ remove: () => Promise.resolve() }),
  };

  const store = KeyValueStore.layerMemory;
  const pageMachineLayer = LauncherUpdatePage.stored(`page:${key}`).pipe(Layer.provide(store));
  const updatesLayer = phoneLauncherUpdates({ plugin, name: "LauncherUpdate", ready: "ready", settled: "settled" });
  const hostLayer = Layer.succeed(LauncherPageHost, {
    saveDrafts: () => Effect.sync(() => state.saved),
    reconnect: () => Effect.void,
    tell: () => Effect.void,
  });
  const updatesFacadeLayer = Layer.succeed(LauncherUpdateMachine, {
    changes: Stream.empty,
    get: () => Effect.sync((): Updates => ({ ...LauncherUpdate.initial, activity: state.activity })),
    send: () => Effect.void,
  });
  const pageFacadeLayer = Layer.effect(
    LauncherPageMachine,
    Effect.gen(function* () {
      const m = yield* LauncherUpdatePage.Machine;
      return {
        changes: m.changes,
        get: () => m.get(),
        send: (event: Event) =>
          Effect.matchEffect(m.send(event), {
            onFailure: (err) =>
              Effect.sync(() => {
                state.lastOutcome = "refused";
                state.lastOut = [];
              }).pipe(Effect.andThen(Effect.fail(err))),
            onSuccess: (moved) =>
              Effect.sync(() => {
                state.lastOutcome = "accepted";
                state.lastOut = moved.out;
                return moved;
              }),
          }),
      };
    }),
  ).pipe(Layer.provide(pageMachineLayer));

  const fullLayer = Layer.mergeAll(store, pageMachineLayer, updatesLayer, launcherActivations, hostLayer, updatesFacadeLayer, pageFacadeLayer);
  const runtime = ManagedRuntime.make(fullLayer);

  runtime.runSync(
    Effect.gen(function* () {
      const activations = yield* LauncherActivations;
      for (let i = 1; i <= 8; i++) {
        yield* activations.numbered({ activationId: `act-${i}`, bridgeId: `br-${i}` });
      }
    }),
  );

  return {
    runtime,
    get updateState() { return state.updateState; },
    set updateState(v) { state.updateState = v; },
    get unreadable() { return state.unreadable; },
    set unreadable(v) { state.unreadable = v; },
    get saved() { return state.saved; },
    set saved(v) { state.saved = v; },
    get activity() { return state.activity; },
    set activity(v) { state.activity = v; },
    get lastOutcome() { return state.lastOutcome; },
    set lastOutcome(v) { state.lastOutcome = v; },
    get lastOut() { return state.lastOut; },
    set lastOut(v) { state.lastOut = v; },
  };
}

type PageSlot = ReturnType<typeof makeSlot>;
const slots = new Map<string, PageSlot>();

function slotOf(key: string): PageSlot {
  const existing = slots.get(key);
  if (existing !== undefined) return existing;
  const made = makeSlot(key);
  slots.set(key, made);
  return made;
}

async function sendDirect(slot: PageSlot, event: Event): Promise<"accepted" | "refused"> {
  slot.lastOut = [];
  const exit = await slot.runtime.runPromiseExit(
    Effect.flatMap(LauncherUpdatePage.Machine, (m) => m.send(event)),
  );
  if (Exit.isSuccess(exit)) {
    slot.lastOut = exit.value.out;
    return "accepted";
  }
  const tags = exit.cause.reasons.flatMap((r) => (r._tag === "Fail" ? [r.error._tag] : []));
  if (tags.includes("Rejected")) return "refused";
  throw new Error(`launcherUpdatePage machine failed: ${String(exit.cause)}`);
}

async function reset(): Promise<void> {
  for (const slot of slots.values()) await slot.runtime.dispose();
  slots.clear();
}

export const driver: Driver<Page> & AsyncDisposable = {
  reset,
  async dispatch(key, event: Event) {
    const slot = slotOf(key);
    slot.lastOutcome = undefined;
    slot.lastOut = [];
    if (event.type === "read") {
      if (event.activation <= 0 || event.bridge <= 0 || event.stage === "NoUpdate") {
        return sendDirect(slot, event);
      }
      slot.unreadable = false;
      slot.updateState = {
        pending: true,
        phase: event.stage === "Paused" ? "paused" : "preparing",
        activationId: `act-${event.activation}`,
        bridgeId: `br-${event.bridge}`,
        canContinue: event.canContinue,
        automatic: event.automatic,
      };
      await slot.runtime.runPromise(readActivation());
      return slot.lastOutcome ?? "refused";
    }
    if (event.type === "unreadable") {
      slot.unreadable = true;
      await slot.runtime.runPromise(readActivation());
      return slot.lastOutcome ?? "refused";
    }
    if (event.type === "endUpdate") {
      const current = await slot.runtime.runPromise(Effect.flatMap(LauncherUpdatePage.Machine, (m) => m.get()));
      const hasIds = event.activation > 0 && event.bridge > 0;
      const matchesCurrent = event.activation === current.activation && event.bridge === current.bridge;
      if (!hasIds && !matchesCurrent) {
        return sendDirect(slot, event);
      }
      slot.unreadable = false;
      const wireOutcome = SETTLEMENT_WIRE[event.ending];
      slot.updateState = {
        pending: false,
        ...(hasIds ? { activationId: `act-${event.activation}`, bridgeId: `br-${event.bridge}` } : {}),
        ...(wireOutcome !== undefined ? { outcome: wireOutcome } : {}),
        resume: event.resume,
        idle: event.idle,
      };
      await slot.runtime.runPromise(readActivation());
      return slot.lastOutcome ?? "refused";
    }
    if (event.type === "flushed") {
      slot.saved = event.saved;
      const candidate = activityFor(event.engaged);
      if (sameEngaged(engagedOf(candidate), event.engaged)) {
        slot.activity = candidate;
        const produced = await slot.runtime.runPromise(carryLauncherPage({ tag: "Flush", activation: event.activation }));
        if (produced !== undefined) return sendDirect(slot, produced);
      }
      return sendDirect(slot, event);
    }
    if (event.type === "continued") {
      const current = await slot.runtime.runPromise(Effect.flatMap(LauncherUpdatePage.Machine, (m) => m.get()));
      const produced = await slot.runtime.runPromise(carryLauncherPage({ tag: "Continue", activation: current.activation }));
      if (produced !== undefined) return sendDirect(slot, produced);
      return sendDirect(slot, event);
    }
    return sendDirect(slot, event);
  },
  async receive(key, raw) {
    const slot = slotOf(key);
    slot.lastOut = [];
    const exit = await slot.runtime.runPromiseExit(
      Effect.flatMap(LauncherUpdatePage.Machine, (m) => m.receive(raw)),
    );
    if (Exit.isSuccess(exit)) {
      slot.lastOut = exit.value.out;
      return "accepted";
    }
    const tags = exit.cause.reasons.flatMap((r) => (r._tag === "Fail" ? [r.error._tag] : []));
    if (tags.includes("Rejected") || tags.includes("NotAnEvent")) return "refused";
    throw new Error(`launcherUpdatePage receive failed: ${String(exit.cause)}`);
  },
  observe: (key) => slotOf(key).runtime.runPromise(Effect.flatMap(LauncherUpdatePage.Machine, (m) => m.get())),
  observeOutput: (key) => [...slotOf(key).lastOut],
  [Symbol.asyncDispose]: reset,
};

export const options: Options<Page> = { keys: ["page-a", "page-b"] };
