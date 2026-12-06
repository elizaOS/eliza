// spec/os/android/home.md, "Story: Show my apps and open the one I chose"
import type { Driver, Options } from "../../gen/os__android__home.conformance.ts";
import type { Event, LauncherInventory } from "../../gen/os__android__home.ts";
import type { DefaultAppStatus, InstalledApp, Launcher, LauncherBridge } from "../../src/bridges/definitions/system.ts";
import { createLauncher } from "../../src/bridges/system.vibe";

interface ObservedHome {
  readonly status: "idle" | "loading" | "ready" | "failed";
  readonly apps: readonly number[];
  readonly dial: boolean;
  readonly launching: "dial" | "app" | null;
  readonly error: "none" | "no-longer-installed" | "app-refused" | "dial-refused";
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
  settled: boolean;
}

function deferred<T>(): Deferred<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const box: Deferred<T> = {
    promise,
    settled: false,
    resolve(value) {
      if (box.settled) return;
      box.settled = true;
      resolve(value);
    },
    reject(error) {
      if (box.settled) return;
      box.settled = true;
      reject(error);
    },
  };
  void promise.catch(() => {});
  return box;
}

function appFor(component: number): InstalledApp {
  return {
    packageName: `app.pkg.${component}`,
    activityName: `app.pkg.${component}.Main`,
    label: `App ${component}`,
  };
}

function idFromApp(app: InstalledApp): number {
  const suffix = app.packageName.slice("app.pkg.".length);
  return Number(suffix);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

interface HomeSlot {
  readonly launcher: Launcher;
  shown: boolean;
  activeReadTicket: number;
  activeHandoffTicket: number;
  readonly listReads: Map<number, Deferred<{ apps: InstalledApp[] }>>;
  readonly dialReads: Map<number, Deferred<DefaultAppStatus>>;
  readonly handoffs: Map<number, Deferred<void>>;
}

const slots = new Map<string, HomeSlot>();

function makeSlot(): HomeSlot {
  const state = {
    shown: false,
    activeReadTicket: 0,
    activeHandoffTicket: 0,
    listReads: new Map<number, Deferred<{ apps: InstalledApp[] }>>(),
    dialReads: new Map<number, Deferred<DefaultAppStatus>>(),
    handoffs: new Map<number, Deferred<void>>(),
  };

  const bridge: LauncherBridge = {
    list: () => {
      state.activeReadTicket += 1;
      const d = deferred<{ apps: InstalledApp[] }>();
      state.listReads.set(state.activeReadTicket, d);
      return d.promise;
    },
    resolveDefault: () => {
      const d = deferred<DefaultAppStatus>();
      state.dialReads.set(state.activeReadTicket, d);
      return d.promise;
    },
    launch: () => {
      state.activeHandoffTicket += 1;
      const d = deferred<void>();
      state.handoffs.set(state.activeHandoffTicket, d);
      return d.promise;
    },
    openDefault: () => {
      state.activeHandoffTicket += 1;
      const d = deferred<void>();
      state.handoffs.set(state.activeHandoffTicket, d);
      return d.promise;
    },
  };

  const launcher = createLauncher(bridge);
  return {
    launcher,
    listReads: state.listReads,
    dialReads: state.dialReads,
    handoffs: state.handoffs,
    get shown() { return state.shown; },
    set shown(v) { state.shown = v; },
    get activeReadTicket() { return state.activeReadTicket; },
    set activeReadTicket(v) { state.activeReadTicket = v; },
    get activeHandoffTicket() { return state.activeHandoffTicket; },
    set activeHandoffTicket(v) { state.activeHandoffTicket = v; },
  };
}

function slotOf(key: string): HomeSlot {
  const existing = slots.get(key);
  if (existing !== undefined) return existing;
  const made = makeSlot();
  slots.set(key, made);
  return made;
}

function observeSlot(slot: HomeSlot): ObservedHome {
  const snap = slot.launcher.snapshot();
  return {
    status: snap.status,
    apps: snap.apps.map(idFromApp).sort((a, b) => a - b),
    dial: snap.dial !== null,
    launching: snap.launching === "dial" ? "dial" : snap.launching !== null ? "app" : null,
    error: snap.launchError === null ? "none" : snap.launchError.kind,
  };
}

function projectState(state: LauncherInventory): ObservedHome {
  return {
    status: state.inventory === "InventoryIdle" ? "idle" : state.inventory === "InventoryLoading" ? "loading" : state.inventory === "InventoryReady" ? "ready" : "failed",
    apps: [...state.apps].sort((a, b) => a - b),
    dial: state.dial === "DialAvailable",
    launching: state.handoff === "OpeningDial" ? "dial" : state.handoff === "OpeningApp" ? "app" : null,
    error: state.error === "NoLaunchError" ? "none" : state.error === "NoLongerInstalled" ? "no-longer-installed" : state.error === "AppRefused" ? "app-refused" : "dial-refused",
  };
}

function reset(): void {
  for (const slot of slots.values()) {
    for (const d of slot.listReads.values()) d.reject(new Error("reset"));
    for (const d of slot.dialReads.values()) d.reject(new Error("reset"));
    for (const d of slot.handoffs.values()) d.reject(new Error("reset"));
    void slot.launcher.retire();
  }
  slots.clear();
}

export const driver: Driver<ObservedHome> & AsyncDisposable = {
  reset,
  async dispatch(key, event: Event) {
    const slot = slotOf(key);
    const before = slot.launcher.snapshot();
    switch (event.type) {
      case "showHome": {
        if (slot.shown) return "refused";
        await slot.launcher.show();
        slot.shown = true;
        return "accepted";
      }
      case "retireHome": {
        if (!slot.shown) return "refused";
        await slot.launcher.retire();
        slot.shown = false;
        for (const d of slot.listReads.values()) d.reject(new Error("retired"));
        for (const d of slot.dialReads.values()) d.reject(new Error("retired"));
        for (const d of slot.handoffs.values()) d.reject(new Error("retired"));
        slot.listReads.clear();
        slot.dialReads.clear();
        slot.handoffs.clear();
        return "accepted";
      }
      case "loadInventory": {
        if (!slot.shown) return "refused";
        void slot.launcher.load();
        await flush();
        return "accepted";
      }
      case "refreshHome": {
        if (!slot.shown || event.signal === "HomeHidden" || before.status === "idle") return "refused";
        const signal = event.signal === "PackagesChanged" ? "packages-changed" : "resumed";
        void slot.launcher.refresh(signal);
        await flush();
        return "accepted";
      }
      case "receiveList": {
        const read = slot.listReads.get(event.ticket);
        if (!slot.shown || event.ticket !== slot.activeReadTicket || read === undefined || read.settled) return "refused";
        read.resolve({ apps: event.listed.map(appFor) });
        await flush();
        return "accepted";
      }
      case "receiveListFailure": {
        const read = slot.listReads.get(event.ticket);
        if (!slot.shown || event.ticket !== slot.activeReadTicket || read === undefined || read.settled) return "refused";
        read.reject(new Error("list failed"));
        await flush();
        return "accepted";
      }
      case "receiveDial": {
        const read = slot.dialReads.get(event.ticket);
        if (!slot.shown || event.ticket !== slot.activeReadTicket || read === undefined || read.settled) return "refused";
        read.resolve(event.role === "DialAvailable"
          ? { role: "dial", available: true, packageName: "app.dialer", label: "Phone" }
          : { role: "dial", available: false });
        await flush();
        return "accepted";
      }
      case "openApp": {
        if (!slot.shown || before.launching !== null) return "refused";
        void slot.launcher.launch(appFor(event.component));
        await flush();
        return "accepted";
      }
      case "openDial": {
        if (!slot.shown || before.launching !== null || before.dial === null) return "refused";
        void slot.launcher.openDial();
        await flush();
        return "accepted";
      }
      case "settleHandoff": {
        const active = slot.handoffs.get(event.ticket);
        if (before.launching === null || event.ticket !== slot.activeHandoffTicket || active === undefined || active.settled) return "refused";
        if (event.answer === "Opened") active.resolve(undefined);
        else active.reject(new Error("refused"));
        await flush();
        return "accepted";
      }
      case "dismissError": {
        if (before.launchError === null) return "refused";
        await slot.launcher.clearError();
        return "accepted";
      }
    }
  },
  observe: (key) => observeSlot(slotOf(key)),
  [Symbol.asyncDispose]: () => {
    reset();
    return Promise.resolve();
  },
};

export const options: Options<ObservedHome> = {
  view: projectState,
  keys: ["home-a", "home-b"],
};
