// spec/blocker/index.md, "Story: Block distractions for a chosen interval"; spec/blocker/index.md, "Observations and expiry callbacks only affect the matching generation"
import type { AppBlockerPlugin } from "@elizaos/capacitor-appblocker";
import type { WebsiteBlockerPlugin } from "@elizaos/capacitor-websiteblocker";
import { Effect, Layer } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import { TestClock } from "effect/testing";
import type { Driver, Options } from "../../gen/blocker.conformance.ts";
import type { Event, FocusBlock } from "../../gen/blocker.ts";
import {
  FocusBackend,
  clearFocus,
  createNativeFocusBackend,
  enableFocus,
  reconcileFocus,
} from "../../src/index.vibe";

interface EntitySlot {
  rawState: string | undefined;
  active: boolean;
  targets: readonly string[];
}

const slots = new Map<string, EntitySlot>();

function initialBlock(): FocusBlock {
  return {
    phase: "BlockIdle",
    ownerId: "",
    blockKind: "WebsiteBlock",
    targets: [],
    generation: 0,
    expiry: 0,
  };
}

function slotOf(key: string): EntitySlot {
  let slot = slots.get(key);
  if (!slot) {
    slot = { rawState: undefined, active: false, targets: [] };
    slots.set(key, slot);
  }
  return slot;
}

function readSlotState(slot: EntitySlot): FocusBlock {
  if (slot.rawState === undefined) return initialBlock();
  return JSON.parse(slot.rawState) as FocusBlock;
}

function makeKvLayer(slot: EntitySlot) {
  return Layer.succeed(
    KeyValueStore.KeyValueStore,
    KeyValueStore.make({
      get: () => Effect.succeed(slot.rawState),
      getUint8Array: () => Effect.succeed(undefined),
      set: (_k, value) => Effect.sync(() => {
        slot.rawState = typeof value === "string" ? value : new TextDecoder().decode(value);
      }),
      remove: () => Effect.sync(() => { slot.rawState = undefined; }),
      clear: Effect.sync(() => { slot.rawState = undefined; }),
      keys: Effect.sync(() => (slot.rawState === undefined ? [] : ["focus"])),
      size: Effect.sync(() => (slot.rawState === undefined ? 0 : 1)),
    }),
  );
}

function makeNativeBackendLayer(slot: EntitySlot) {
  const grantedPermissions = () => Promise.resolve({
    status: "granted" as const,
    canRequest: false,
    canOpenSettings: false,
    settingsTarget: null,
    engine: "usage-stats-overlay" as const,
    capabilities: {
      canSelectApps: true,
      canBlockApps: true,
      canScheduleTimedBlocks: true,
      canUnblockEarly: true,
      requiresFamilyControls: false,
      requiresUsageAccess: true,
      requiresOverlay: true,
    },
  });
  const appPlugin: AppBlockerPlugin = {
    checkPermissions: grantedPermissions,
    requestPermissions: grantedPermissions,
    getInstalledApps: () => Promise.resolve({ apps: [] }),
    selectApps: () => Promise.resolve({ cancelled: true, apps: [] }),
    blockApps: () => Promise.reject(new Error("awaiting device observation")),
    unblockApps: () => Promise.reject(new Error("awaiting device observation")),
    getStatus: () => Promise.resolve({
      status: slot.active ? "active" : "inactive",
      available: true,
      active: slot.active,
      platform: "android",
      engine: "usage-stats-overlay",
      capabilities: {
        canSelectApps: true,
        canBlockApps: true,
        canScheduleTimedBlocks: true,
        canUnblockEarly: true,
        requiresFamilyControls: false,
        requiresUsageAccess: true,
        requiresOverlay: true,
      },
      blockedCount: slot.active ? slot.targets.length : 0,
      blockedPackageNames: slot.active ? [...slot.targets] : [],
      endsAt: null,
      permissionStatus: "granted",
      canRequest: false,
      canOpenSettings: false,
      settingsTarget: null,
    }),
  };

  const websitePlugin: WebsiteBlockerPlugin = {
    checkPermissions: () => Promise.resolve({
      status: "granted",
      canRequest: false,
      canOpenSettings: false,
      settingsTarget: null,
      engine: "content-blocker",
      reason: "granted",
    }),
    requestPermissions: () => Promise.resolve({
      status: "granted",
      canRequest: false,
      canOpenSettings: false,
      settingsTarget: null,
      engine: "content-blocker",
      reason: "granted",
    }),
    openSettings: () => Promise.resolve({ opened: false, target: "contentBlocker", actualTarget: "contentBlocker", reason: "not-needed" }),
    startBlock: () => Promise.reject(new Error("awaiting device observation")),
    stopBlock: () => Promise.reject(new Error("awaiting device observation")),
    getStatus: () => Promise.resolve({
      status: slot.active ? "active" : "inactive",
      available: true,
      active: slot.active,
      hostsFilePath: null,
      platform: "ios",
      engine: "content-blocker",
      websites: slot.active ? [...slot.targets] : [],
      requestedWebsites: slot.active ? [...slot.targets] : [],
      blockedWebsites: slot.active ? [...slot.targets] : [],
      allowedWebsites: [],
      matchMode: "exact",
      endsAt: null,
      canUnblockEarly: true,
      requiresElevation: false,
      supportsElevationPrompt: false,
      elevationPromptMethod: null,
      permissionStatus: "granted",
      canRequestPermission: false,
    }),
  };

  return Layer.succeed(FocusBackend, createNativeFocusBackend(appPlugin, websitePlugin));
}

async function runWithClock<A, E>(
  slot: EntitySlot,
  nowMs: number,
  program: Effect.Effect<A, E, FocusBackend | KeyValueStore.KeyValueStore>,
): Promise<{ readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: E }> {
  const combined = Layer.mergeAll(makeKvLayer(slot), makeNativeBackendLayer(slot), TestClock.layer());
  const timed = Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    return yield* program;
  });
  return Effect.runPromise(
    Effect.match(Effect.provide(timed, combined), {
      onFailure: (error) => ({ ok: false as const, error }),
      onSuccess: (value) => ({ ok: true as const, value }),
    }),
  );
}

export const driver: Driver & AsyncDisposable = {
  reset() {
    slots.clear();
  },

  async dispatch(key: string, event: Event, by?: unknown) {
    const slot = slotOf(key);
    const current = readSlotState(slot);
    const actor = typeof by === "string" ? by : "";

    if (event.type === "requestBlock") {
      const before = slot.rawState;
      const result = await runWithClock(
        slot,
        event.now,
        enableFocus({
          ownerId: event.ownerId,
          blockKind: event.blockKind,
          targets: event.targets,
          deadline: event.deadline,
          actor,
        }),
      );
      if (result.ok) return "accepted";
      const after = readSlotState(slot);
      if (slot.rawState !== before && after.phase === "ApplyingBlock") return "accepted";
      return "refused";
    }

    if (event.type === "observeApplied") {
      if (current.phase !== "ApplyingBlock") return "refused";
      slot.active = event.applied;
      slot.targets = event.applied ? [...current.targets] : [];
      const result = await runWithClock(
        slot,
        0,
        reconcileFocus(current.ownerId, current.blockKind, actor, event.generation),
      );
      return result.ok ? "accepted" : "refused";
    }

    if (event.type === "requestClear") {
      if (current.ownerId === "") return "refused";
      const before = slot.rawState;
      const result = await runWithClock(
        slot,
        event.now,
        clearFocus(current.ownerId, current.blockKind, event.generation, actor === "scheduler", actor),
      );
      if (result.ok) return "accepted";
      const after = readSlotState(slot);
      if (slot.rawState !== before && after.phase === "ClearingBlock") return "accepted";
      return "refused";
    }

    if (event.type === "observeCleared") {
      if (current.phase !== "ClearingBlock") return "refused";
      slot.active = !event.cleared;
      slot.targets = event.cleared ? [] : [...current.targets];
      const result = await runWithClock(
        slot,
        0,
        reconcileFocus(current.ownerId, current.blockKind, actor, event.generation),
      );
      return result.ok ? "accepted" : "refused";
    }

    return "refused";
  },

  observe(key: string): FocusBlock {
    return readSlotState(slotOf(key));
  },

  [Symbol.asyncDispose]() {
    slots.clear();
    return Promise.resolve();
  },
};

export const options: Options = { keys: ["a", "b"], steps: 20 };
