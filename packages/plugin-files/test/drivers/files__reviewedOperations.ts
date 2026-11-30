// spec/files/reviewedOperations.md, "Story: Act only on the file revision I reviewed"; spec/files/reviewedOperations.md, "Trash owns a journal entry before moving the row"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Clock, Deferred, Duration, Effect, Exit, Fiber, FileSystem, Layer, PlatformError } from "effect";
import type { Driver, Options } from "../../gen/files__reviewedOperations.conformance.ts";
import type { MoveOutcome, TrashRow } from "../../gen/files__reviewedOperations.ts";
import { FilesVolume } from "@elizaos/plugin-files-client";
import { localVolume } from "../../src/storage/local-volume.vibe";

interface Gate<A> {
  readonly wait: Effect.Effect<A>;
  readonly open: (value: A) => Promise<void>;
  readonly openSync: (value: A) => void;
}

function makeGate<A>(): Gate<A> {
  const held = Effect.runSync(Deferred.make<A>());
  return {
    wait: Deferred.await(held),
    open: (value) => Effect.runPromise(Deferred.done(held, Exit.succeed(value))).then(() => undefined),
    openSync: (value) => { Deferred.doneUnsafe(held, Exit.succeed(value)); },
  };
}

interface Entity {
  readonly root: string;
  now: number;
  deletedAt: number;
  closing: boolean;
  trashId: string | undefined;
  running: Fiber.Fiber<unknown, unknown> | undefined;
  moveGate: Gate<MoveOutcome> | undefined;
  moveReady: Gate<void> | undefined;
  undoGate: Gate<void> | undefined;
  undoReady: Gate<void> | undefined;
  pruneInfoGate: Gate<boolean> | undefined;
  pruneInfoReady: Gate<void> | undefined;
  pruneDataResult: boolean;
  pruneAttempted: boolean;
  directCompleteAck: boolean | undefined;
  run: <A, E>(work: Effect.Effect<A, E, FilesVolume>) => Effect.Effect<A, E>;
}

const entities = new Map<string, Entity>();

function createEntity(): Entity {
  const root = mkdtempSync(join(tmpdir(), "files-reviewed-ops-"));
  writeFileSync(join(root, "file.txt"), "hello");
  const baseFs = Effect.runSync(Effect.provide(FileSystem.FileSystem, NodeFileSystem.layer));
  const entity: Entity = {
    root,
    now: 0,
    deletedAt: 0,
    closing: false,
    trashId: undefined,
    running: undefined,
    moveGate: undefined,
    moveReady: undefined,
    undoGate: undefined,
    undoReady: undefined,
    pruneInfoGate: undefined,
    pruneInfoReady: undefined,
    pruneDataResult: true,
    pruneAttempted: false,
    directCompleteAck: undefined,
    run: <A, E>(work: Effect.Effect<A, E, FilesVolume>) => work as Effect.Effect<A, E>,
  };

  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => entity.now,
    currentTimeMillis: Effect.sync(() => entity.now),
    currentTimeNanosUnsafe: () => BigInt(entity.now) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(entity.now) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(entity.now) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(entity.now) * 1_000_000n),
    sleep: (duration) => Effect.sleep(Duration.millis(Math.min(1, Duration.toMillis(duration)))),
  };

  const gatedFs: FileSystem.FileSystem = {
    ...baseFs,
    rename: (oldPath, newPath) => {
      if (!entity.closing && !oldPath.includes(".Trash-files") && newPath.includes(join(".Trash-files", "files"))) {
        const g = makeGate<MoveOutcome>();
        entity.moveGate = g;
        entity.moveReady?.openSync(undefined);
        return Effect.flatMap(g.wait, (outcome) => {
          entity.moveGate = undefined;
          if (outcome === "MoveSucceeded") return baseFs.rename(oldPath, newPath);
          if (outcome === "MoveUnknownOutcome") {
            return Effect.fail(PlatformError.systemError({ _tag: "Unknown", module: "FileSystem", method: "rename", pathOrDescriptor: oldPath }));
          }
          return Effect.fail(PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "rename", pathOrDescriptor: oldPath }));
        });
      }
      return baseFs.rename(oldPath, newPath);
    },
    writeFileString: (path, data, options) => {
      const write = baseFs.writeFileString(path, data, options);
      if (!entity.closing && path.includes(join(".Trash-files", "info")) && data.includes('"phase":"MoveFailed"')) {
        return Effect.flatMap(write, () => {
          if (entity.closing) return Effect.void;
          const g = makeGate<void>();
          entity.undoGate = g;
          entity.undoReady?.openSync(undefined);
          return Effect.tap(g.wait, () => Effect.sync(() => { entity.undoGate = undefined; }));
        });
      }
      return write;
    },
    remove: (path, options) => {
      if (path.includes(join(".Trash-files", "files"))) {
        entity.pruneAttempted = true;
        if (!entity.pruneDataResult) {
          return Effect.fail(PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "remove", pathOrDescriptor: path }));
        }
        return baseFs.remove(path, options);
      }
      if (path.includes(join(".Trash-files", "info"))) {
        const direct = entity.directCompleteAck;
        if (direct !== undefined) {
          entity.directCompleteAck = undefined;
          if (!direct) {
            return Effect.fail(PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "remove", pathOrDescriptor: path }));
          }
          return baseFs.remove(path, options);
        }
        if (!entity.closing && readState(entity).phase === "Expiring") {
          const g = makeGate<boolean>();
          entity.pruneInfoGate = g;
          entity.pruneInfoReady?.openSync(undefined);
          return Effect.flatMap(g.wait, (ack) => {
            entity.pruneInfoGate = undefined;
            if (!ack) {
              return Effect.fail(PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "remove", pathOrDescriptor: path }));
            }
            return baseFs.remove(path, options);
          });
        }
      }
      return baseFs.remove(path, options);
    },
  };

  const fsLayer = Layer.succeed(FileSystem.FileSystem, gatedFs);
  const volumeLayer = localVolume(root).pipe(
    Layer.provide(Layer.mergeAll(fsLayer, NodePath.layer)),
  );
  const volume = Effect.runSync(Effect.provide(FilesVolume, volumeLayer));
  const fullLayer = Layer.succeed(FilesVolume, volume);

  entity.run = <A, E>(work: Effect.Effect<A, E, FilesVolume>) =>
    work.pipe(
      Effect.provide(fullLayer),
      Effect.provideService(Clock.Clock, clock),
    );
  return entity;
}

function getEntity(key: string): Entity {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const made = createEntity();
  entities.set(key, made);
  return made;
}

function infoFile(root: string): { readonly id: string; readonly row: TrashRow } | undefined {
  const dir = join(root, ".Trash-files", "info");
  if (!existsSync(dir)) return undefined;
  const files = readdirSync(dir).filter((name) => name.endsWith(".json"));
  if (files.length === 0) return undefined;
  const id = files[0].slice(0, -".json".length);
  const parsed = JSON.parse(readFileSync(join(dir, files[0]), "utf8")) as { readonly row: TrashRow };
  return { id, row: parsed.row };
}

function readState(entity: Entity): TrashRow {
  const found = infoFile(entity.root);
  if (found !== undefined) {
    entity.trashId = found.id;
    entity.deletedAt = found.row.deletedAt;
    return found.row;
  }
  if (existsSync(join(entity.root, "file.txt"))) {
    return { phase: "Visible", journal: false, resident: false, deletedAt: 0 };
  }
  return { phase: "Gone", journal: false, resident: false, deletedAt: entity.deletedAt };
}

async function finishRunning(entity: Entity): Promise<void> {
  const fiber = entity.running;
  entity.running = undefined;
  if (fiber !== undefined) await Effect.runPromise(Fiber.await(fiber));
}

export const driver: Driver<TrashRow> = {
  async reset() {
    for (const entity of entities.values()) {
      entity.closing = true;
      entity.moveGate?.openSync("MoveUnknownOutcome");
      entity.undoGate?.openSync(undefined);
      entity.pruneInfoGate?.openSync(false);
      if (entity.running !== undefined) {
        await Effect.runPromise(Fiber.interrupt(entity.running));
      }
      rmSync(entity.root, { recursive: true, force: true });
    }
    entities.clear();
  },
  async dispatch(key, event) {
    const entity = getEntity(key);
    const current = readState(entity);
    switch (event.type) {
      case "journal": {
        if (current.phase !== "Visible" || event.at < 0 || event.op !== "Trash" || !event.row.currentOwner) return "refused";
        entity.now = event.at;
        const path = !event.row.validPath ? "../bad" : !event.row.pathExists ? "missing.txt" : "file.txt";
        let reviewed: readonly string[] | undefined;
        if (event.row.reviewRequired) {
          if (event.row.reviewMatches && event.row.validPath && event.row.pathExists) {
            reviewed = await Effect.runPromise(entity.run(Effect.flatMap(FilesVolume, (v) => v.reviewedIdentities(["file.txt"]))));
          } else {
            reviewed = ["A".repeat(43)];
          }
        }
        const moveReady = makeGate<void>();
        const settled = makeGate<void>();
        entity.moveReady = moveReady;
        const fiber = Effect.runFork(Effect.exit(entity.run(
          Effect.flatMap(FilesVolume, (v) => v.trash({ paths: [path], ...(reviewed === undefined ? {} : { reviewed }) })),
        )).pipe(Effect.tap(() => Effect.sync(() => { settled.openSync(undefined); }))));
        entity.running = fiber;
        await Effect.runPromise(Effect.raceFirst(moveReady.wait, settled.wait));
        entity.moveReady = undefined;
        if (entity.moveGate === undefined) {
          await finishRunning(entity);
          return "refused";
        }
        return "accepted";
      }
      case "moveToTrash": {
        if (current.phase !== "Journaled" || entity.moveGate === undefined) return "refused";
        const g = entity.moveGate;
        if (event.moveOutcome === "MoveFailedOutcome") {
          const undoReady = makeGate<void>();
          entity.undoReady = undoReady;
          await g.open(event.moveOutcome);
          await Effect.runPromise(undoReady.wait);
          entity.undoReady = undefined;
        } else {
          await g.open(event.moveOutcome);
          await finishRunning(entity);
        }
        return "accepted";
      }
      case "undoFailedJournal": {
        if (current.phase !== "MoveFailed" || entity.undoGate === undefined) return "refused";
        const g = entity.undoGate;
        await g.open(undefined);
        await finishRunning(entity);
        return "accepted";
      }
      case "restoreFromTrash": {
        if (current.phase !== "InTrash") return "refused";
        const found = infoFile(entity.root);
        if (found === undefined) return "refused";
        const outcomes = await Effect.runPromise(entity.run(Effect.flatMap(FilesVolume, (v) => v.restore([found.id]))));
        if (outcomes[0]?.status !== "restored") return "refused";
        mkdirSync(entity.root, { recursive: true });
        return "accepted";
      }
      case "prune": {
        if (current.phase !== "InTrash") return "refused";
        entity.now = event.at;
        entity.pruneDataResult = event.erased;
        entity.pruneAttempted = false;
        const pruneInfoReady = makeGate<void>();
        const settled = makeGate<void>();
        entity.pruneInfoReady = pruneInfoReady;
        const fiber = Effect.runFork(Effect.exit(entity.run(
          Effect.flatMap(FilesVolume, (v) => v.trashList()),
        )).pipe(Effect.tap(() => Effect.sync(() => { settled.openSync(undefined); }))));
        entity.running = fiber;
        await Effect.runPromise(Effect.raceFirst(pruneInfoReady.wait, settled.wait));
        entity.pruneInfoReady = undefined;
        if (entity.pruneInfoGate === undefined) {
          await finishRunning(entity);
        }
        return entity.pruneAttempted ? "accepted" : "refused";
      }
      case "completePrune": {
        if (current.phase !== "Expiring") return "refused";
        if (entity.pruneInfoGate !== undefined) {
          const g = entity.pruneInfoGate;
          await g.open(event.writeAcknowledged);
          await finishRunning(entity);
          return "accepted";
        }
        entity.directCompleteAck = event.writeAcknowledged;
        await Effect.runPromise(entity.run(Effect.flatMap(FilesVolume, (v) => v.trashList())));
        return "accepted";
      }
      default: {
        const unreachable: never = event;
        return unreachable;
      }
    }
  },
  observe: (key) => readState(getEntity(key)),
};

export const options: Options<TrashRow> = { keys: ["a", "b"] };
