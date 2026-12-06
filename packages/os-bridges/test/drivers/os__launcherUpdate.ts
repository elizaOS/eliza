// spec/os/launcherUpdate/index.md, "Story: Read the update channel"; spec/os/launcherUpdate/index.md, "Story: Check for updates"; spec/os/launcherUpdate/index.md, "Story: Install an update"; spec/os/launcherUpdate/index.md, "Story: Allow automatic updates"
import { Effect, Exit, Layer, ManagedRuntime } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver, Options } from "../../gen/os__launcherUpdate.conformance.ts";
import type { Effect as UpdateEffect, Ending, Event, Permission, Release, Updates } from "../../gen/os__launcherUpdate.ts";
import type { LauncherAutomaticUpdates, LauncherInstallStatus, LauncherUpdatePlugin } from "../../src/bridges/definitions/launcher-update.ts";
import {
  LauncherClock,
  LauncherUpdate,
  LauncherUpdateMachine,
  UpdateNames,
  carryLauncherUpdate,
  checkFeed,
  observeLauncher,
  phoneLauncherUpdates,
  startInstall,
  updateNames,
  type ManifestFormat,
} from "../../src/bridges/launcher-update.vibe";

const FORMAT: ManifestFormat = { release: "release@1", index: "index@1" };

const PERMISSION_WIRE: Readonly<Record<Permission, LauncherAutomaticUpdates>> = {
  Starting: "starting",
  Required: "permission-required",
  Supported: "supported",
  Unsupported: "unsupported",
};

const ENDING_WIRE: Readonly<Record<Ending, LauncherInstallStatus | undefined>> = {
  Finished: undefined,
  Deferred: "offer-unavailable",
  OfferChanged: "offer-response-changed",
  OfferWithdrawn: "offer-withdrawn",
  WhileStarting: "starting",
  WithoutPermission: "permission-required",
  WithoutSupport: "unsupported",
};

function hexFor(n: number): string {
  return n.toString(16).padStart(64, "0");
}

function buildUrl(release: Release): string {
  if (release.url <= 0) return "";
  const scheme = release.https ? "https://" : "http://";
  const prefix = release.credentials ? `${scheme}u:p@a.test/` : `${scheme}a.test/`;
  if (release.url <= prefix.length) return prefix.slice(0, release.url);
  return prefix + "a".repeat(release.url - prefix.length);
}

function buildRow(release: Release) {
  return {
    schema: FORMAT.release,
    versionCode: release.version,
    versionName: release.versionName.length === release.name ? release.versionName : "v".repeat(release.name),
    notes: release.releaseNotes.length === release.notes ? release.releaseNotes : "n".repeat(release.notes),
    variant: release.variant === "Launcher" ? "launcher" : "other",
    signerSha256: release.signer > 0 ? hexFor(release.signer) : "",
    sha256: release.digest > 0 ? hexFor(release.digest) : "",
    sizeBytes: release.bytes,
    apkUrl: buildUrl(release),
  };
}

function makeSlot(key: string) {
  const state: {
    snapshot: { appVersionCode?: number; appSigner?: string; appAutomaticUpdates?: LauncherAutomaticUpdates };
    channel: { manifest?: string; manifestSha256?: string };
    installStatus: LauncherInstallStatus | undefined;
    now: number;
    lastOut: readonly UpdateEffect[];
    pendingInstall: Extract<UpdateEffect, { readonly tag: "StartInstall" }> | undefined;
  } = {
    snapshot: {},
    channel: {},
    installStatus: undefined,
    now: 0,
    lastOut: [],
    pendingInstall: undefined,
  };

  const plugin: LauncherUpdatePlugin = {
    snapshot: () => Promise.resolve(state.snapshot),
    checkForUpdate: () => Promise.resolve(state.channel),
    installUpdate: () => Promise.resolve(state.installStatus === undefined ? {} : { status: state.installStatus }),
    updateState: () => Promise.resolve({ idle: true }),
    activateUpdate: () => Promise.resolve(),
    continueUpdate: () => Promise.resolve(),
    openUpdatePermissionSettings: () => Promise.resolve({ status: "opened" }),
    addListener: () => Promise.resolve({ remove: () => Promise.resolve() }),
  };

  const store = KeyValueStore.layerMemory;
  const machineLayer = LauncherUpdate.stored(`updates:${key}`).pipe(Layer.provide(store));
  const namesLayer = updateNames.pipe(Layer.provide(store));
  const clockLayer = Layer.succeed(LauncherClock, {
    now: () => Effect.sync(() => state.now),
    until: () => Effect.never,
  });
  const updatesLayer = phoneLauncherUpdates({ plugin, name: "LauncherUpdate", ready: "ready", settled: "settled" });
  const facadeLayer = Layer.effect(
    LauncherUpdateMachine,
    Effect.gen(function* () {
      const m = yield* LauncherUpdate.Machine;
      return {
        changes: m.changes,
        get: () => m.get(),
        send: (event: Event) =>
          Effect.tap(m.send(event), (acted) =>
            Effect.sync(() => {
              state.lastOut = acted.out;
            }),
          ),
      };
    }),
  ).pipe(Layer.provide(machineLayer));

  const fullLayer = Layer.mergeAll(store, machineLayer, namesLayer, clockLayer, updatesLayer, facadeLayer);
  const runtime = ManagedRuntime.make(fullLayer);

  runtime.runSync(
    Effect.gen(function* () {
      const names = yield* UpdateNames;
      for (let i = 1; i <= 24; i++) yield* names.number(hexFor(i));
    }),
  );

  return {
    runtime,
    get snapshot() { return state.snapshot; },
    set snapshot(v) { state.snapshot = v; },
    get channel() { return state.channel; },
    set channel(v) { state.channel = v; },
    get installStatus() { return state.installStatus; },
    set installStatus(v) { state.installStatus = v; },
    get now() { return state.now; },
    set now(v) { state.now = v; },
    get lastOut() { return state.lastOut; },
    set lastOut(v) { state.lastOut = v; },
    get pendingInstall() { return state.pendingInstall; },
    set pendingInstall(v) { state.pendingInstall = v; },
  };
}

type PhoneSlot = ReturnType<typeof makeSlot>;
const slots = new Map<string, PhoneSlot>();

function slotOf(key: string): PhoneSlot {
  const existing = slots.get(key);
  if (existing !== undefined) return existing;
  const made = makeSlot(key);
  slots.set(key, made);
  return made;
}

async function sendDirect(slot: PhoneSlot, event: Event): Promise<"accepted" | "refused"> {
  slot.lastOut = [];
  const exit = await slot.runtime.runPromiseExit(
    Effect.flatMap(LauncherUpdate.Machine, (m) => m.send(event)),
  );
  if (Exit.isSuccess(exit)) {
    slot.lastOut = exit.value.out;
    for (const out of exit.value.out) {
      if (out.tag === "StartInstall") slot.pendingInstall = out;
      if (out.tag === "OpenInstallSettings") await slot.runtime.runPromise(carryLauncherUpdate(FORMAT, out));
    }
    return "accepted";
  }
  const tags = exit.cause.reasons.flatMap((r) => (r._tag === "Fail" ? [r.error._tag] : []));
  if (tags.includes("Rejected")) return "refused";
  throw new Error(`launcherUpdate machine failed: ${String(exit.cause)}`);
}

async function reset(): Promise<void> {
  for (const slot of slots.values()) await slot.runtime.dispose();
  slots.clear();
}

export const driver: Driver<Updates> & AsyncDisposable = {
  reset,
  async dispatch(key, event: Event) {
    const slot = slotOf(key);
    slot.lastOut = [];
    if (event.type === "observePhone") {
      slot.snapshot = {
        appVersionCode: event.installed,
        appSigner: event.signer > 0 ? hexFor(event.signer) : "",
        appAutomaticUpdates: PERMISSION_WIRE[event.permission],
      };
      const accepted = await slot.runtime.runPromise(observeLauncher());
      return accepted ? "accepted" : "refused";
    }
    if (event.type === "answer") {
      slot.now = event.now;
      if (event.reply.tag === "Withdrawn") {
        slot.channel = {};
      } else if (event.reply.tag === "Unreadable") {
        slot.channel = { manifest: "{bad" };
      } else {
        const rows = event.reply.releases.map(buildRow);
        const manifest = event.reply.index
          ? JSON.stringify({ schema: FORMAT.index, releases: rows })
          : rows.length === 1
            ? JSON.stringify(rows[0])
            : JSON.stringify({ schema: FORMAT.index, releases: rows });
        slot.channel = {
          manifest,
          ...(event.reply.manifest > 0 ? { manifestSha256: hexFor(event.reply.manifest) } : {}),
        };
      }
      const produced = await slot.runtime.runPromise(checkFeed(FORMAT, event.ticket));
      return sendDirect(slot, produced);
    }
    if (event.type === "endInstall" && slot.pendingInstall !== undefined) {
      slot.now = event.now;
      slot.installStatus = ENDING_WIRE[event.ending];
      const offer = slot.pendingInstall;
      const produced = await slot.runtime.runPromise(startInstall(FORMAT, offer));
      const outcome = await sendDirect(slot, produced.type === "endInstall" && produced.ending === event.ending ? produced : event);
      if (outcome === "accepted") slot.pendingInstall = undefined;
      return outcome;
    }
    return sendDirect(slot, event);
  },
  async receive(key, raw) {
    const slot = slotOf(key);
    slot.lastOut = [];
    const exit = await slot.runtime.runPromiseExit(
      Effect.flatMap(LauncherUpdate.Machine, (m) => m.receive(raw)),
    );
    if (Exit.isSuccess(exit)) {
      slot.lastOut = exit.value.out;
      return "accepted";
    }
    const tags = exit.cause.reasons.flatMap((r) => (r._tag === "Fail" ? [r.error._tag] : []));
    if (tags.includes("Rejected") || tags.includes("NotAnEvent")) return "refused";
    throw new Error(`launcherUpdate receive failed: ${String(exit.cause)}`);
  },
  observe: (key) => slotOf(key).runtime.runPromise(Effect.flatMap(LauncherUpdate.Machine, (m) => m.get())),
  observeOutput: (key) => [...slotOf(key).lastOut],
  [Symbol.asyncDispose]: reset,
};

export const options: Options<Updates> = { keys: ["phone-a", "phone-b"] };
