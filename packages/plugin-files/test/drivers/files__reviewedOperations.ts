// spec/files/reviewedOperations.md, "Story: Act only on the file revision I reviewed"; spec/files/reviewedOperations.md, "Trash owns a journal entry before moving the row"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Clock, Effect, FileSystem, Layer, Path, PlatformError } from "effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { FilesVolume, TRASH } from "@elizaos/plugin-files-client";
import type { Driver, Options } from "../../gen/files__reviewedOperations.conformance.ts";
import type { Event, MoveOutcome, TrashPhase, TrashRow } from "../../gen/files__reviewedOperations.ts";
import { localVolume } from "../../src/storage/local-volume.vibe";

type Volume = FilesVolume["Service"];

type Gate =
  | { readonly kind: "idle" }
  | { readonly kind: "beforeMove"; readonly release: (outcome: MoveOutcome) => void; readonly done: Promise<void> }
  | { readonly kind: "beforeUndo"; readonly release: () => void; readonly done: Promise<void> }
  | { readonly kind: "beforeCompletePrune"; readonly release: (acknowledged: boolean) => void; readonly done: Promise<void> };

interface Deferred<A> {
  readonly promise: Promise<A>;
  readonly resolve: (value: A) => void;
}

interface Control {
  now: number;
  gate: Gate;
  cancelling: boolean;
  prunedDeletedAt: number;
  pruneHit: boolean;
  pruneErase: boolean;
  pauseNextInfoRead: boolean;
  pauseNextInfoRemove: boolean;
  nextInfoRemoveSucceeds: boolean | undefined;
  onBeforeMove: (() => void) | undefined;
  onBeforeUndo: (() => void) | undefined;
  onBeforeCompletePrune: (() => void) | undefined;
  activeDone: Promise<void>;
}

interface Entity {
  readonly dir: string;
  readonly volume: Volume;
  readonly clock: Clock.Clock;
  readonly control: Control;
}

const mismatchedToken = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const itemPath = "Download/item.txt";
const targetPath = "Download/target.txt";
const linkPath = "Download/link.txt";
const danglingPath = "Download/dangling.txt";
const missingPath = "Download/missing.txt";
const invalidPath = "../escape.txt";

let scratchRoot: string | undefined;
let baseServices: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path } | undefined;
const entities = new Map<string, Entity>();

function deferred<A>(): Deferred<A> {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((res) => { resolve = res; });
  return { promise, resolve };
}

function fsFailure(method: string, target: string, tag: "PermissionDenied" | "Unknown" = "PermissionDenied"): PlatformError.PlatformError {
  return PlatformError.systemError({
    _tag: tag,
    module: "FileSystem",
    method,
    pathOrDescriptor: target,
    description: "Simulated filesystem failure",
  });
}

function isTrashPhase(value: unknown): value is TrashPhase {
  return value === "Visible" || value === "Journaled" || value === "InTrash" || value === "MoveFailed" || value === "MoveUnknown" || value === "Expiring" || value === "Gone";
}

function parseTrashRow(raw: string): TrashRow | undefined {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || !("row" in parsed)) return undefined;
  const row = parsed.row;
  if (typeof row !== "object" || row === null) return undefined;
  if (!("phase" in row) || !("journal" in row) || !("resident" in row) || !("deletedAt" in row)) return undefined;
  if (!isTrashPhase(row.phase) || typeof row.journal !== "boolean" || typeof row.resident !== "boolean" || typeof row.deletedAt !== "number") return undefined;
  return { phase: row.phase, journal: row.journal, resident: row.resident, deletedAt: row.deletedAt };
}

async function services(): Promise<{ readonly fs: FileSystem.FileSystem; readonly path: Path.Path }> {
  if (baseServices === undefined) {
    baseServices = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        return { fs, path };
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  }
  return baseServices;
}

async function rootDir(): Promise<string> {
  scratchRoot ??= await realpath(await mkdtemp(join(tmpdir(), "files-reviewed-driver-")));
  return scratchRoot;
}

function makeClock(control: Control): Clock.Clock {
  return {
    currentTimeMillisUnsafe: () => control.now,
    currentTimeMillis: Effect.sync(() => control.now),
    currentTimeNanosUnsafe: () => BigInt(control.now) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(control.now) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(control.now) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(control.now) * 1_000_000n),
    sleep: () => Effect.void,
  };
}

function runOf<A, E>(entity: Entity, work: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(Effect.provideService(work, Clock.Clock, entity.clock));
}

async function seedDirectory(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  const download = join(dir, "Download");
  await mkdir(download, { recursive: true });
  await writeFile(join(dir, itemPath), "reviewed file");
  await writeFile(join(dir, targetPath), "link target");
  await symlink(join(dir, targetPath), join(dir, linkPath));
  await symlink(join(dir, "Download/no-such-target.txt"), join(dir, danglingPath));
}

async function resetDirectory(dir: string): Promise<void> {
  await rm(join(dir, TRASH), { recursive: true, force: true });
  if (!(await fileExists(join(dir, itemPath)))) {
    await writeFile(join(dir, itemPath), "reviewed file");
  }
}

function freshControl(): Control {
  return {
    now: 0,
    gate: { kind: "idle" },
    cancelling: false,
    prunedDeletedAt: 0,
    pruneHit: false,
    pruneErase: false,
    pauseNextInfoRead: false,
    pauseNextInfoRemove: false,
    nextInfoRemoveSucceeds: undefined,
    onBeforeMove: undefined,
    onBeforeUndo: undefined,
    onBeforeCompletePrune: undefined,
    activeDone: Promise.resolve(),
  };
}

async function createEntity(key: string): Promise<Entity> {
  const dir = join(await rootDir(), key);
  await seedDirectory(dir);
  const { fs: baseFs, path: basePath } = await services();
  const trashFilesPrefix = `${join(dir, TRASH, "files")}${sep}`;
  const trashInfoPrefix = `${join(dir, TRASH, "info")}${sep}`;
  const control = freshControl();
  const clock = makeClock(control);

  const wrappedFs: FileSystem.FileSystem = {
    ...baseFs,
    writeFileString(target, data, opts) {
      return Effect.tap(baseFs.writeFileString(target, data, opts), () => Effect.sync(() => {
        if (!target.startsWith(trashInfoPrefix)) return;
        const row = parseTrashRow(data);
        if (row === undefined) return;
        if (row.phase === "MoveFailed" && !control.cancelling) control.pauseNextInfoRead = true;
        if (row.phase === "Expiring") {
          control.prunedDeletedAt = row.deletedAt;
          if (!control.cancelling) control.pauseNextInfoRemove = true;
        }
      }));
    },
    readFileString(target, encoding) {
      if (target.startsWith(trashInfoPrefix) && control.pauseNextInfoRead) {
        control.pauseNextInfoRead = false;
        if (!control.cancelling) {
          return Effect.flatMap(
            Effect.promise(() => {
              const wait = deferred<void>();
              control.gate = { kind: "beforeUndo", release: () => wait.resolve(), done: control.activeDone };
              const notify = control.onBeforeUndo;
              control.onBeforeUndo = undefined;
              notify?.();
              return wait.promise;
            }),
            () => baseFs.readFileString(target, encoding),
          );
        }
      }
      return baseFs.readFileString(target, encoding);
    },
    rename(oldPath, newPath) {
      if (newPath.startsWith(trashFilesPrefix)) {
        if (control.cancelling) return Effect.fail(fsFailure("rename", newPath));
        return Effect.flatMap(
          Effect.promise(() => {
            const wait = deferred<MoveOutcome>();
            control.gate = { kind: "beforeMove", release: wait.resolve, done: control.activeDone };
            const notify = control.onBeforeMove;
            control.onBeforeMove = undefined;
            notify?.();
            return wait.promise;
          }),
          (outcome) => outcome === "MoveSucceeded"
            ? baseFs.rename(oldPath, newPath)
            : Effect.fail(fsFailure("rename", newPath, outcome === "MoveUnknownOutcome" ? "Unknown" : "PermissionDenied")),
        );
      }
      return baseFs.rename(oldPath, newPath);
    },
    remove(target, opts) {
      if (target.startsWith(trashFilesPrefix)) {
        control.pruneHit = true;
        return control.pruneErase ? baseFs.remove(target, opts) : Effect.fail(fsFailure("remove", target));
      }
      if (target.startsWith(trashInfoPrefix)) {
        if (control.pauseNextInfoRemove) {
          control.pauseNextInfoRemove = false;
          if (!control.cancelling) {
            return Effect.flatMap(
              Effect.promise(() => {
                const wait = deferred<boolean>();
                control.gate = { kind: "beforeCompletePrune", release: wait.resolve, done: control.activeDone };
                const notify = control.onBeforeCompletePrune;
                control.onBeforeCompletePrune = undefined;
                notify?.();
                return wait.promise;
              }),
              (acknowledged) => acknowledged ? baseFs.remove(target, opts) : Effect.fail(fsFailure("remove", target)),
            );
          }
        }
        if (control.nextInfoRemoveSucceeds !== undefined) {
          const allow = control.nextInfoRemoveSucceeds;
          control.nextInfoRemoveSucceeds = undefined;
          return allow ? baseFs.remove(target, opts) : Effect.fail(fsFailure("remove", target));
        }
      }
      return baseFs.remove(target, opts);
    },
  };

  const layer = localVolume(dir).pipe(
    Layer.provide(Layer.merge(Layer.succeed(FileSystem.FileSystem, wrappedFs), Layer.succeed(Path.Path, basePath))),
  );
  const volume = await Effect.runPromise(
    Effect.gen(function* () { return yield* FilesVolume; }).pipe(Effect.provide(layer)),
  );
  return { dir, volume, clock, control };
}

async function entityOf(key: string): Promise<Entity> {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const made = await createEntity(key);
  entities.set(key, made);
  return made;
}

async function drain(entity: Entity): Promise<void> {
  const { control } = entity;
  control.cancelling = true;
  const current = control.gate;
  control.gate = { kind: "idle" };
  switch (current.kind) {
    case "idle":
      return;
    case "beforeMove":
      current.release("MoveFailedOutcome");
      await current.done;
      return;
    case "beforeUndo":
      current.release();
      await current.done;
      return;
    case "beforeCompletePrune":
      current.release(true);
      await current.done;
      return;
  }
}

async function fileExists(target: string): Promise<boolean> {
  return await stat(target).then(() => true, () => false);
}

async function directoryNames(target: string): Promise<string[]> {
  return await readdir(target).catch(() => []);
}

async function trashRecordId(dir: string): Promise<string | undefined> {
  const infos = (await directoryNames(join(dir, TRASH, "info"))).filter((name) => name.endsWith(".json"));
  if (infos.length !== 1) return undefined;
  return infos[0].slice(0, -".json".length);
}

async function diskRow(entity: Entity): Promise<TrashRow> {
  const infoDir = join(entity.dir, TRASH, "info");
  const filesDir = join(entity.dir, TRASH, "files");
  const infos = (await directoryNames(infoDir)).filter((name) => name.endsWith(".json"));
  const dataFiles = await directoryNames(filesDir);
  if (infos.length > 1) throw new Error(`Expected at most one trash journal, found ${infos.length}`);
  if (infos.length === 1) {
    const id = infos[0].slice(0, -".json".length);
    const raw = await readFile(join(infoDir, infos[0]), "utf8");
    const row = parseTrashRow(raw);
    if (row === undefined) throw new Error(`Corrupt trash journal ${infos[0]}`);
    const resident = await fileExists(join(filesDir, id));
    if (row.resident !== resident || !row.journal) {
      throw new Error(`Journal ${JSON.stringify(row)} disagrees with disk residency ${String(resident)}`);
    }
    return { phase: row.phase, journal: true, resident, deletedAt: row.deletedAt };
  }
  if (dataFiles.length > 0) {
    throw new Error(`Orphan trash payload without journal: ${dataFiles.join(", ")}`);
  }
  if (await fileExists(join(entity.dir, itemPath))) {
    return { phase: "Visible", journal: false, resident: false, deletedAt: 0 };
  }
  return { phase: "Gone", journal: false, resident: false, deletedAt: entity.control.prunedDeletedAt };
}

function targetFor(row: Extract<Event, { type: "journal" }>["row"]): string {
  if (!row.validPath) return invalidPath;
  if (!row.currentOwner) return row.pathExists ? linkPath : danglingPath;
  if (!row.pathExists) return missingPath;
  return itemPath;
}

async function sendJournal(entity: Entity, event: Extract<Event, { type: "journal" }>): Promise<"accepted" | "refused"> {
  const { control } = entity;
  if (control.gate.kind !== "idle" || event.op !== "Trash" || event.at < 0) return "refused";
  if ((await diskRow(entity)).phase === "MoveUnknown") return "refused";
  const path = targetFor(event.row);
  let reviewed: readonly string[] | undefined;
  if (event.row.reviewRequired) {
    if (event.row.reviewMatches && path === itemPath) {
      const tokens = await runOf(entity, entity.volume.reviewedIdentities([path]).pipe(Effect.catch(() => Effect.succeed(undefined))));
      reviewed = tokens ?? [mismatchedToken];
    } else {
      reviewed = [mismatchedToken];
    }
  }
  control.now = event.at;
  const paused = deferred<void>();
  control.onBeforeMove = () => paused.resolve();
  const completion = deferred<void>();
  control.activeDone = completion.promise;
  const work = runOf(entity, entity.volume.trash({ paths: [path], ...(reviewed === undefined ? {} : { reviewed }) })).finally(() => {
    completion.resolve();
  });
  const outcome = await Promise.race([
    paused.promise.then(() => "paused" as const),
    work.then(() => "finished" as const),
  ]);
  if (outcome === "paused") return "accepted";
  control.onBeforeMove = undefined;
  return "refused";
}

async function sendMoveToTrash(entity: Entity, event: Extract<Event, { type: "moveToTrash" }>): Promise<"accepted" | "refused"> {
  const { control } = entity;
  if (control.gate.kind !== "beforeMove") return "refused";
  const { release, done } = control.gate;
  control.gate = { kind: "idle" };
  if (event.moveOutcome !== "MoveFailedOutcome") {
    release(event.moveOutcome);
    await done;
    return "accepted";
  }
  const paused = deferred<void>();
  control.onBeforeUndo = () => paused.resolve();
  release("MoveFailedOutcome");
  const outcome = await Promise.race([
    paused.promise.then(() => "paused" as const),
    done.then(() => "finished" as const),
  ]);
  control.onBeforeUndo = undefined;
  if (outcome !== "paused") throw new Error("Failed trash move did not pause before undoing its journal");
  return "accepted";
}

async function sendUndoFailedJournal(entity: Entity): Promise<"accepted" | "refused"> {
  const { control } = entity;
  if (control.gate.kind !== "beforeUndo") return "refused";
  const { release, done } = control.gate;
  control.gate = { kind: "idle" };
  release();
  await done;
  return "accepted";
}

async function sendRestoreFromTrash(entity: Entity): Promise<"accepted" | "refused"> {
  const { control } = entity;
  if (control.gate.kind !== "idle") return "refused";
  const id = await trashRecordId(entity.dir);
  if (id === undefined) return "refused";
  const outcomes = await runOf(entity, entity.volume.restore([id]));
  return outcomes[0]?.status === "restored" ? "accepted" : "refused";
}

async function sendPrune(entity: Entity, event: Extract<Event, { type: "prune" }>): Promise<"accepted" | "refused"> {
  const { control } = entity;
  if (control.gate.kind !== "idle") return "refused";
  const current = await diskRow(entity);
  if (current.phase === "Expiring") return "refused";
  control.now = event.at;
  control.pruneHit = false;
  control.pruneErase = event.erased;
  const paused = deferred<void>();
  control.onBeforeCompletePrune = () => paused.resolve();
  const completion = deferred<void>();
  control.activeDone = completion.promise;
  const work = runOf(entity, entity.volume.trashList()).finally(() => {
    completion.resolve();
  });
  const outcome = await Promise.race([
    paused.promise.then(() => "paused" as const),
    work.then(() => "finished" as const),
  ]);
  control.onBeforeCompletePrune = undefined;
  if (outcome === "paused") return "accepted";
  return control.pruneHit ? "accepted" : "refused";
}

async function sendCompletePrune(entity: Entity, event: Extract<Event, { type: "completePrune" }>): Promise<"accepted" | "refused"> {
  const { control } = entity;
  if (control.gate.kind === "beforeCompletePrune") {
    const { release, done } = control.gate;
    control.gate = { kind: "idle" };
    release(event.writeAcknowledged);
    await done;
    return "accepted";
  }
  if (control.gate.kind !== "idle") return "refused";
  const current = await diskRow(entity);
  if (current.phase !== "Expiring") return "refused";
  control.nextInfoRemoveSucceeds = event.writeAcknowledged;
  await runOf(entity, entity.volume.trashList());
  return "accepted";
}

async function send(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = await entityOf(key);
  switch (event.type) {
    case "journal": return await sendJournal(entity, event);
    case "moveToTrash": return await sendMoveToTrash(entity, event);
    case "undoFailedJournal": return await sendUndoFailedJournal(entity);
    case "restoreFromTrash": return await sendRestoreFromTrash(entity);
    case "prune": return await sendPrune(entity, event);
    case "completePrune": return await sendCompletePrune(entity, event);
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

export const driver: Driver<TrashRow> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const entity of entities.values()) {
      await drain(entity);
      await resetDirectory(entity.dir);
      Object.assign(entity.control, freshControl());
    }
  },
  dispatch: (key, event) => send(key, event),
  observe: async (key) => await diskRow(await entityOf(key)),
  async [Symbol.asyncDispose]() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
    const root = scratchRoot;
    scratchRoot = undefined;
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  },
};

export const options: Options<TrashRow> = {
  keys: ["a", "b"],
};
