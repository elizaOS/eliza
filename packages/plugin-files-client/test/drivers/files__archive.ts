// spec/files/archive.md, "Story: Download exactly the files I selected"; spec/files/archive.md, "Only the current reviewed selection is handed to download"
import { Effect, Fiber } from "effect";
import type { Driver, Options } from "../../gen/files__archive.conformance.ts";
import type { Event, ExportFlight } from "../../gen/files__archive.ts";
import { mediaDownloads, type DownloadOutcome, type DownloadPorts, type SelectedMedia } from "../../src/documents/archive.vibe";

type Downloads = Effect.Success<ReturnType<typeof mediaDownloads>>;

type Gate =
  | { readonly kind: "idle" }
  | { readonly kind: "read"; readonly release: (valid: boolean) => void }
  | { readonly kind: "encode"; readonly release: (encoded: boolean) => void }
  | { readonly kind: "reread"; readonly release: (rereadMatches: boolean) => void };

interface Entity {
  readonly downloads: Downloads;
  ownerCurrent: boolean;
  visible: boolean;
  currentBatchId: number;
  gate: Gate;
  onPause: (() => void) | undefined;
  fiber: Fiber.Fiber<DownloadOutcome> | undefined;
  done: Promise<DownloadOutcome | undefined>;
}

const sampleBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const entities = new Map<string, Entity>();
const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work);

function pauseGate<A>(entity: Entity, make: (resolve: (value: A) => void) => Gate): Effect.Effect<A> {
  return Effect.promise(() => new Promise<A>((resolve) => {
    entity.gate = make(resolve);
    const notify = entity.onPause;
    entity.onPause = undefined;
    notify?.();
  }));
}

async function waitPauseOrDone(entity: Entity): Promise<"paused" | "done"> {
  if (entity.gate.kind !== "idle") return "paused";
  const paused = new Promise<"paused">((resolve) => { entity.onPause = () => resolve("paused"); });
  const outcome = await Promise.race([paused, entity.done.then(() => "done" as const)]);
  entity.onPause = undefined;
  return outcome;
}

async function createEntity(): Promise<Entity> {
  const holder: { entity?: Entity } = {};
  const ports: DownloadPorts = {
    read: (sources) => Effect.map(
      pauseGate<boolean>(holder.entity!, (release) => ({ kind: "read", release })),
      (valid): readonly SelectedMedia[] | undefined => valid
        ? sources.map((source, index) => ({ source, name: `item-${index + 1}.jpg`, mimeType: "image/jpeg", bytes: sampleBytes }))
        : undefined,
    ),
    encode: () => Effect.map(
      pauseGate<boolean>(holder.entity!, (release) => ({ kind: "encode", release })),
      (ok) => ok ? new Blob([sampleBytes], { type: "image/jpeg" }) : undefined,
    ),
    reread: () => pauseGate<boolean>(holder.entity!, (release) => ({ kind: "reread", release })),
    currentBatchId: () => holder.entity!.currentBatchId,
    ownerCurrent: () => holder.entity!.ownerCurrent,
    visible: () => holder.entity!.visible,
    deliver: () => Effect.void,
  };
  const downloads = await run(mediaDownloads(ports));
  const entity: Entity = {
    downloads,
    ownerCurrent: true,
    visible: true,
    currentBatchId: 1,
    gate: { kind: "idle" },
    onPause: undefined,
    fiber: undefined,
    done: Promise.resolve(undefined),
  };
  holder.entity = entity;
  return entity;
}

async function entityOf(key: string): Promise<Entity> {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const made = await createEntity();
  entities.set(key, made);
  return made;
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

async function send(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = await entityOf(key);
  const current = await run(entity.downloads.state());
  switch (event.type) {
    case "beginDownload": {
      if (entity.gate.kind !== "idle") return "refused";
      if (event.batchId <= 0 || event.count < 1 || event.count > 100 || !event.distinct || !event.ownerCurrent) {
        return "refused";
      }
      entity.ownerCurrent = event.ownerCurrent;
      entity.currentBatchId = event.batchId;
      const sources = Array.from({ length: event.count }, (_, idx) => `file-${idx + 1}`);
      let resolveDone!: (outcome: DownloadOutcome | undefined) => void;
      entity.done = new Promise<DownloadOutcome | undefined>((resolve) => { resolveDone = resolve; });
      entity.fiber = Effect.runFork(
        entity.downloads.download(sources, event.batchId).pipe(
          Effect.tap((outcome) => Effect.sync(() => { resolveDone(outcome); })),
          Effect.onInterrupt(() => Effect.sync(() => { resolveDone(undefined); })),
        ),
      );
      const waited = await waitPauseOrDone(entity);
      return waited === "paused" ? "accepted" : "refused";
    }
    case "finishBatch": {
      if (current.phase !== "ReadingBatch" || event.exportId !== current.ticket || entity.gate.kind !== "read") return "refused";
      const release = entity.gate.release;
      entity.gate = { kind: "idle" };
      release(event.payloadValid);
      if (event.payloadValid) await waitPauseOrDone(entity);
      else await entity.done;
      return "accepted";
    }
    case "finishEncoding": {
      if (current.phase !== "BuildingExport" || event.exportId !== current.ticket || entity.gate.kind !== "encode") return "refused";
      const release = entity.gate.release;
      entity.gate = { kind: "idle" };
      release(event.encoded);
      if (event.encoded) await waitPauseOrDone(entity);
      else await entity.done;
      return "accepted";
    }
    case "checkAndRequest": {
      if (current.phase !== "DownloadReady" || event.exportId !== current.ticket || entity.gate.kind !== "reread") return "refused";
      entity.currentBatchId = event.batchId;
      entity.ownerCurrent = event.ownerCurrent;
      entity.visible = event.visible;
      const release = entity.gate.release;
      entity.gate = { kind: "idle" };
      release(event.rereadMatches);
      await entity.done;
      return "accepted";
    }
    case "retireDownload": {
      if (current.phase !== "ReadingBatch" && current.phase !== "BuildingExport" && current.phase !== "DownloadReady") return "refused";
      await run(entity.downloads.retire());
      await drain(entity);
      return "accepted";
    }
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

export const driver: Driver<ExportFlight> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
  },
  dispatch: (key, event) => send(key, event),
  observe: async (key) => await run((await entityOf(key)).downloads.state()),
  async [Symbol.asyncDispose]() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
  },
};

export const options: Options<ExportFlight> = {
  keys: ["a", "b"],
};
