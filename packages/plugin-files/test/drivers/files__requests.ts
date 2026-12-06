// spec/files/requests.md, "Story: Open the file I asked for, and only from what I was shown"; spec/files/requests.md, "A request waits for the view, then access, then the owner's selection, while it stays current"
import { Effect, Fiber } from "effect";
import { filesView, type OpenOutcome, type OpenPorts } from "@elizaos/plugin-files-client";
import type { Driver, Options } from "../../gen/files__requests.conformance.ts";
import type { Event, FileRequest, RequestPhase, ViewLoad } from "../../gen/files__requests.ts";

type View = Effect.Success<ReturnType<typeof filesView>>;

type Gate =
  | { readonly kind: "idle" }
  | { readonly kind: "commitView"; readonly release: (confirmed: boolean) => void }
  | { readonly kind: "access"; readonly release: (granted: boolean) => void }
  | { readonly kind: "select"; readonly release: (granted: boolean) => void };

interface Entity {
  readonly view: View;
  phase: RequestPhase;
  active: boolean;
  epoch: number;
  owner: number;
  generation: number;
  snapshot: number;
  cancelled: boolean;
  load: ViewLoad;
  opened: boolean;
  released: boolean;
  grantDelivered: boolean;
  gate: Gate;
  onPause: (() => void) | undefined;
  fiber: Fiber.Fiber<OpenOutcome> | undefined;
  done: Promise<OpenOutcome | undefined>;
}

const entities = new Map<string, Entity>();
const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work);

async function createEntity(): Promise<Entity> {
  return {
    view: await run(filesView()),
    phase: "RequestIdle",
    active: false,
    epoch: 0,
    owner: 0,
    generation: 0,
    snapshot: 0,
    cancelled: false,
    load: "Unread",
    opened: false,
    released: false,
    grantDelivered: false,
    gate: { kind: "idle" },
    onPause: undefined,
    fiber: undefined,
    done: Promise.resolve(undefined),
  };
}

async function entityOf(key: string): Promise<Entity> {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const made = await createEntity();
  entities.set(key, made);
  return made;
}

function pauseOn(entity: Entity, kind: "commitView" | "access" | "select"): Effect.Effect<boolean> {
  return Effect.promise(() => new Promise<boolean>((resolve) => {
    entity.gate = { kind, release: resolve };
    const notify = entity.onPause;
    entity.onPause = undefined;
    notify?.();
  }));
}

async function waitForPauseOrDone(entity: Entity): Promise<"paused" | "done"> {
  if (entity.gate.kind !== "idle") return "paused";
  const paused = new Promise<"paused">((resolve) => {
    entity.onPause = () => resolve("paused");
  });
  const outcome = await Promise.race([paused, entity.done.then(() => "done" as const)]);
  entity.onPause = undefined;
  return outcome;
}

async function drain(entity: Entity): Promise<void> {
  const current = entity.gate;
  entity.gate = { kind: "idle" };
  if (current.kind !== "idle") current.release(false);
  if (entity.fiber !== undefined) {
    await run(Fiber.interrupt(entity.fiber));
    entity.fiber = undefined;
  }
  await entity.done;
}

async function sendBeginRequest(entity: Entity): Promise<"accepted" | "refused"> {
  if (entity.phase !== "RequestIdle") return "refused";
  const ports: OpenPorts = {
    commitView: () => pauseOn(entity, "commitView"),
    access: () => pauseOn(entity, "access"),
    select: () => pauseOn(entity, "select"),
    release: () => Effect.sync(() => { entity.released = true; }),
  };
  entity.owner = entity.epoch;
  entity.snapshot = entity.generation;
  let resolveDone!: (outcome: OpenOutcome | undefined) => void;
  entity.done = new Promise<OpenOutcome | undefined>((resolve) => { resolveDone = resolve; });
  entity.fiber = Effect.runFork(
    entity.view.open({ path: "Download/item.txt" }, ports).pipe(
      Effect.tap((outcome) => Effect.sync(() => {
        if (outcome.kind === "opened") {
          entity.phase = "FileOpened";
          entity.opened = true;
        } else {
          entity.phase = "RequestRefused";
        }
        resolveDone(outcome);
      })),
      Effect.onInterrupt(() => Effect.sync(() => { resolveDone(undefined); })),
    ),
  );
  const waited = await waitForPauseOrDone(entity);
  if (waited !== "paused") throw new Error("filesView.open did not pause after beginRequest");
  entity.phase = entity.gate.kind === "commitView" ? "AwaitingView" : "AwaitingAccess";
  return "accepted";
}

async function sendCommitView(entity: Entity, confirmed: boolean): Promise<"accepted" | "refused"> {
  if (entity.phase !== "AwaitingView" || entity.gate.kind !== "commitView") return "refused";
  const release = entity.gate.release;
  entity.gate = { kind: "idle" };
  release(confirmed);
  const waited = await waitForPauseOrDone(entity);
  if (waited === "paused") {
    entity.phase = "AwaitingAccess";
    entity.active = true;
    entity.epoch += 1;
    entity.owner = entity.epoch;
    entity.generation += 1;
    entity.snapshot = entity.generation;
    entity.load = "Loading";
  }
  return "accepted";
}

async function sendAccessReply(entity: Entity, granted: boolean): Promise<"accepted" | "refused"> {
  if (entity.phase !== "AwaitingAccess" || entity.gate.kind !== "access") return "refused";
  const release = entity.gate.release;
  entity.gate = { kind: "idle" };
  release(granted);
  const waited = await waitForPauseOrDone(entity);
  if (waited === "paused") entity.phase = "AwaitingSelection";
  return "accepted";
}

async function sendSelectionReply(entity: Entity, granted: boolean): Promise<"accepted" | "refused"> {
  if (entity.phase !== "AwaitingSelection" || entity.gate.kind !== "select") return "refused";
  entity.grantDelivered = granted;
  const release = entity.gate.release;
  entity.gate = { kind: "idle" };
  release(granted);
  await entity.done;
  return "accepted";
}

async function send(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = await entityOf(key);
  switch (event.type) {
    case "beginRequest": return sendBeginRequest(entity);
    case "commitView": return sendCommitView(entity, event.confirmed);
    case "accessReply": return sendAccessReply(entity, event.granted);
    case "selectionReply": return sendSelectionReply(entity, event.granted);
    case "cancelRequest": {
      const pending = entity.phase === "AwaitingView" || entity.phase === "AwaitingAccess" || entity.phase === "AwaitingSelection";
      if (!pending || entity.cancelled) return "refused";
      await run(entity.view.cancel());
      entity.cancelled = true;
      return "accepted";
    }
    case "enterFiles": {
      if (!(await run(entity.view.enter()))) return "refused";
      entity.active = true;
      entity.epoch += 1;
      entity.generation += 1;
      entity.load = "Loading";
      return "accepted";
    }
    case "leaveFiles": {
      if (!(await run(entity.view.leave()))) return "refused";
      entity.active = false;
      entity.epoch += 1;
      return "accepted";
    }
    case "replaceRows": {
      const shown = await run(entity.view.show({}, { entries: [], complete: true, empty: true }));
      if (shown === undefined) return "refused";
      entity.generation += 1;
      return "accepted";
    }
    case "loadReply": {
      if (!(await run(entity.view.loaded(event.success)))) return "refused";
      entity.load = event.success ? "Loaded" : "LoadFailed";
      return "accepted";
    }
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

export const driver: Driver<FileRequest> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
  },
  dispatch: (key, event) => send(key, event),
  async observe(key) {
    const entity = await entityOf(key);
    return {
      phase: entity.phase,
      active: entity.active,
      epoch: entity.epoch,
      owner: entity.owner,
      generation: entity.generation,
      snapshot: entity.snapshot,
      cancelled: entity.cancelled,
      load: entity.load,
      opened: entity.opened,
      released: entity.released,
      grantDelivered: entity.grantDelivered,
    };
  },
  async [Symbol.asyncDispose]() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
  },
};

export const options: Options<FileRequest> = {
  keys: ["a", "b"],
};
