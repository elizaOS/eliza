// spec/files/reviewedOperations.md, "Story: Act only on the file revision I reviewed"; spec/files/reviewedOperations.md, "Trash owns a journal entry before moving the row"
import { Clock, Effect, Exit, Layer } from "effect";
import type { Driver, Options } from "../../gen/files__reviewedOperations.conformance.ts";
import type { Event, TrashRow } from "../../gen/files__reviewedOperations.ts";
import { LibraryFailed, LibraryRefused, LibraryStore, LIBRARY_ROOT, type LibraryPlan, type LibraryRefusal, type LibraryRow } from "../../src/storage/library.vibe";
import { importLibraryFile, libraryVolume } from "../../src/storage/library-volume.vibe";
import { decodeRecord, TRASH } from "../../src/storage/trash-journal.vibe";
import { FilesVolume } from "../../src/storage/volume.vibe";
import { createEntityPool, defaultKeys, manualClock, run } from "./_files-harness.ts";

type Volume = FilesVolume["Service"];

type PauseGate =
  | { readonly kind: "idle" }
  | { readonly kind: "move"; readonly resolve: (ok: boolean) => void; readonly done: Promise<void> }
  | { readonly kind: "undo"; readonly resolve: () => void; readonly done: Promise<void> }
  | { readonly kind: "prune"; readonly resolve: (ok: boolean) => void; readonly done: Promise<void> };

interface LibraryControl {
  clockMs: number;
  pause: PauseGate;
  draining: boolean;
  lastDeletedAt: number;
  pruneTouched: boolean;
  allowPruneErase: boolean;
  holdNextRead: boolean;
  holdNextDelete: boolean;
  overrideRecordDelete: boolean | undefined;
  notify: { move?: () => void; undo?: () => void; prune?: () => void };
  inFlight: Promise<void>;
}

interface LibraryEntity {
  readonly rows: Map<string, LibraryRow>;
  readonly storeLayer: Layer.Layer<LibraryStore>;
  readonly volume: Volume;
  readonly clock: Clock.Clock;
  readonly ctrl: LibraryControl;
}

const wrongToken = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const itemPath = "Download/item.txt";
const missingPath = "Download/missing.txt";
const invalidPath = "../escape.txt";
const trashPath = `${TRASH}/item.txt`;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function decodeTrashBytes(bytes: Uint8Array | undefined): TrashRow | undefined {
  if (bytes === undefined) return undefined;
  const exit = Effect.runSyncExit(decodeRecord(decoder.decode(bytes)));
  return Exit.isSuccess(exit) ? exit.value.row : undefined;
}

function cloneRow(row: LibraryRow): LibraryRow {
  return row.bytes === undefined ? { ...row } : { ...row, bytes: row.bytes.slice() };
}

function snapshotOf(rows: Map<string, LibraryRow>): LibraryRow[] {
  return [...rows.values()].map(cloneRow);
}

function applyPlan(rows: Map<string, LibraryRow>, plan: LibraryPlan): void {
  for (const id of plan.remove) rows.delete(id);
  for (const row of plan.put) rows.set(row.id, cloneRow(row));
}

function trashFolderId(rows: Map<string, LibraryRow>): string | undefined {
  for (const row of rows.values()) {
    if (row.parentId === LIBRARY_ROOT && row.name === TRASH && row.directory) return row.id;
  }
  return undefined;
}

function newControl(): LibraryControl {
  return {
    clockMs: 0,
    pause: { kind: "idle" },
    draining: false,
    lastDeletedAt: 0,
    pruneTouched: false,
    allowPruneErase: false,
    holdNextRead: false,
    holdNextDelete: false,
    overrideRecordDelete: undefined,
    notify: {},
    inFlight: Promise.resolve(),
  };
}

function withClock<A, E>(entity: LibraryEntity, work: Effect.Effect<A, E>): Promise<A> {
  return run(Effect.provideService(work, Clock.Clock, entity.clock));
}

async function seedLibrary(entity: LibraryEntity): Promise<void> {
  entity.rows.clear();
  await withClock(entity, entity.volume.createFolder("", "Download"));
  await withClock(
    entity,
    Effect.provide(
      importLibraryFile("Download", { name: "item.txt", mimeType: "text/plain", bytes: encoder.encode("reviewed file") }),
      entity.storeLayer,
    ),
  );
}

function classifyPlan(rows: Map<string, LibraryRow>, plan: LibraryPlan) {
  const trashId = trashFolderId(rows);
  if (trashId === undefined) {
    return { movingToTrash: false, writtenJournal: undefined as TrashRow | undefined, deletingTrashData: false, deletingTrashRecord: false };
  }
  const movingToTrash = plan.put.some((row) => row.parentId === trashId && !row.name.endsWith(".json"));
  const journalRow = plan.put.find((row) => row.parentId === trashId && row.name.endsWith(".json"));
  const writtenJournal = journalRow === undefined ? undefined : decodeTrashBytes(journalRow.bytes);
  let deletingTrashData = false;
  let deletingTrashRecord = false;
  for (const id of plan.remove) {
    const existing = rows.get(id);
    if (existing !== undefined && existing.parentId === trashId) {
      if (existing.name.endsWith(".json")) deletingTrashRecord = true;
      else deletingTrashData = true;
    }
  }
  return { movingToTrash, writtenJournal, deletingTrashData, deletingTrashRecord };
}

function awaitBoolPause<E>(
  ctrl: LibraryControl,
  kind: "move" | "prune",
  onApprove: () => void,
  onReject: () => E,
): Effect.Effect<void, E> {
  return Effect.flatMap(
    Effect.promise(() => {
      const wait = Promise.withResolvers<boolean>();
      ctrl.pause = { kind, resolve: wait.resolve, done: ctrl.inFlight };
      const wake = ctrl.notify[kind];
      ctrl.notify[kind] = undefined;
      wake?.();
      return wait.promise;
    }),
    (ok) => ok ? Effect.sync(onApprove) : Effect.fail(onReject()),
  );
}

async function createEntity(): Promise<LibraryEntity> {
  const rows = new Map<string, LibraryRow>();
  const ctrl = newControl();
  const clock = manualClock(() => ctrl.clockMs);

  const storeLayer = Layer.succeed(LibraryStore, {
    rows: () => {
      if (ctrl.holdNextRead) {
        ctrl.holdNextRead = false;
        if (!ctrl.draining) {
          return Effect.map(
            Effect.promise(() => {
              const wait = Promise.withResolvers<void>();
              ctrl.pause = { kind: "undo", resolve: () => wait.resolve(), done: ctrl.inFlight };
              const wake = ctrl.notify.undo;
              ctrl.notify.undo = undefined;
              wake?.();
              return wait.promise;
            }),
            () => snapshotOf(rows),
          );
        }
      }
      return Effect.sync(() => snapshotOf(rows));
    },
    commit: (plan: (all: readonly LibraryRow[]) => LibraryPlan | LibraryRefusal) =>
      Effect.suspend((): Effect.Effect<void, LibraryFailed | LibraryRefused> => {
        const answer = plan(snapshotOf(rows));
        if (typeof answer === "string") {
          return Effect.fail(new LibraryRefused({ answer, message: answer }));
        }
        const kind = classifyPlan(rows, answer);
        if (kind.movingToTrash) {
          const refused = () => new LibraryRefused({ answer: "LibraryStale", message: "The move was refused before committing." });
          if (ctrl.draining) return Effect.fail(refused());
          return awaitBoolPause(ctrl, "move", () => { applyPlan(rows, answer); }, refused);
        }
        if (kind.deletingTrashData) {
          ctrl.pruneTouched = true;
          return ctrl.allowPruneErase
            ? Effect.sync(() => { applyPlan(rows, answer); })
            : Effect.fail(new LibraryFailed({ message: "Simulated erase failure" }));
        }
        if (kind.deletingTrashRecord) {
          const failed = () => new LibraryFailed({ message: "Simulated record cleanup failure" });
          if (ctrl.holdNextDelete) {
            ctrl.holdNextDelete = false;
            if (!ctrl.draining) {
              return awaitBoolPause(ctrl, "prune", () => { applyPlan(rows, answer); }, failed);
            }
          }
          if (ctrl.overrideRecordDelete !== undefined) {
            const ok = ctrl.overrideRecordDelete;
            ctrl.overrideRecordDelete = undefined;
            return ok ? Effect.sync(() => { applyPlan(rows, answer); }) : Effect.fail(failed());
          }
        }
        return Effect.sync(() => {
          applyPlan(rows, answer);
          const written = kind.writtenJournal;
          if (written !== undefined) {
            if (written.phase === "MoveFailed" && !ctrl.draining) ctrl.holdNextRead = true;
            if (written.phase === "Expiring") {
              ctrl.lastDeletedAt = written.deletedAt;
              if (!ctrl.draining) ctrl.holdNextDelete = true;
            }
          }
        });
      }),
  });

  const volume = await run(
    Effect.gen(function* () { return yield* FilesVolume; }).pipe(Effect.provide(libraryVolume().pipe(Layer.provide(storeLayer)))),
  );
  const entity: LibraryEntity = { rows, storeLayer, volume, clock, ctrl };
  await seedLibrary(entity);
  return entity;
}

async function drainEntity(entity: LibraryEntity): Promise<void> {
  const { ctrl } = entity;
  ctrl.draining = true;
  const current = ctrl.pause;
  ctrl.pause = { kind: "idle" };
  if (current.kind === "idle") return;
  if (current.kind === "undo") current.resolve();
  else current.resolve(current.kind === "prune");
  await current.done;
}

function hasVisibleItem(rows: Map<string, LibraryRow>): boolean {
  const download = [...rows.values()].find((row) => row.parentId === LIBRARY_ROOT && row.name === "Download" && row.directory);
  return download !== undefined && [...rows.values()].some((row) => row.parentId === download.id && row.name === "item.txt" && !row.directory);
}

function observeLibrary(entity: LibraryEntity): TrashRow {
  const trashId = trashFolderId(entity.rows);
  const children = trashId === undefined ? [] : [...entity.rows.values()].filter((row) => row.parentId === trashId);
  const records = children.filter((row) => row.name.endsWith(".json"));
  const payloads = children.filter((row) => !row.name.endsWith(".json"));
  if (records.length > 1) throw new Error(`Expected at most one trash journal, found ${records.length}`);
  if (records.length === 1) {
    const id = records[0].name.slice(0, -".json".length);
    const row = decodeTrashBytes(records[0].bytes);
    if (row === undefined) throw new Error(`Corrupt trash journal ${records[0].name}`);
    const resident = payloads.some((payload) => payload.name === id);
    if (row.resident !== resident || !row.journal) {
      throw new Error(`Journal ${JSON.stringify(row)} disagrees with store residency ${String(resident)}`);
    }
    return { phase: row.phase, journal: true, resident, deletedAt: row.deletedAt };
  }
  if (payloads.length > 0) throw new Error(`Orphan trash payload without journal: ${payloads.map((row) => row.name).join(", ")}`);
  return hasVisibleItem(entity.rows)
    ? { phase: "Visible", journal: false, resident: false, deletedAt: 0 }
    : { phase: "Gone", journal: false, resident: false, deletedAt: entity.ctrl.lastDeletedAt };
}

async function runUntilPause<A>(
  entity: LibraryEntity,
  slot: "move" | "prune",
  work: Effect.Effect<A, unknown>,
): Promise<"paused" | "finished"> {
  const paused = Promise.withResolvers<void>();
  entity.ctrl.notify[slot] = () => paused.resolve();
  const finished = Promise.withResolvers<void>();
  entity.ctrl.inFlight = finished.promise;
  const running = withClock(entity, work).finally(() => finished.resolve());
  const outcome = await Promise.race([
    paused.promise.then(() => "paused" as const),
    running.then(() => "finished" as const),
  ]);
  entity.ctrl.notify[slot] = undefined;
  return outcome;
}

const pool = createEntityPool(createEntity, drainEntity);

async function dispatchEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = await pool.get(key);
  const { ctrl } = entity;
  switch (event.type) {
    case "journal": {
      if (ctrl.pause.kind !== "idle" || event.op !== "Trash" || event.at < 0) return "refused";
      const path = !event.row.validPath ? invalidPath : !event.row.currentOwner ? trashPath : !event.row.pathExists ? missingPath : itemPath;
      const reviewed = !event.row.reviewRequired
        ? undefined
        : event.row.reviewMatches && path === itemPath
          ? (await withClock(entity, entity.volume.reviewedIdentities([path]).pipe(Effect.catch(() => Effect.succeed(undefined))))) ?? [wrongToken]
          : [wrongToken];
      ctrl.clockMs = event.at;
      const outcome = await runUntilPause(entity, "move", entity.volume.trash({ paths: [path], ...(reviewed === undefined ? {} : { reviewed }) }));
      return outcome === "paused" ? "accepted" : "refused";
    }
    case "moveToTrash": {
      if (ctrl.pause.kind !== "move") return "refused";
      const { resolve, done } = ctrl.pause;
      ctrl.pause = { kind: "idle" };
      if (event.acknowledged) {
        resolve(true);
        await done;
        return "accepted";
      }
      const paused = Promise.withResolvers<void>();
      ctrl.notify.undo = () => paused.resolve();
      resolve(false);
      const outcome = await Promise.race([paused.promise.then(() => "paused" as const), done.then(() => "finished" as const)]);
      ctrl.notify.undo = undefined;
      if (outcome !== "paused") throw new Error("Failed trash move did not pause before undoing its journal");
      return "accepted";
    }
    case "undoFailedJournal": {
      if (ctrl.pause.kind !== "undo") return "refused";
      const { resolve, done } = ctrl.pause;
      ctrl.pause = { kind: "idle" };
      resolve();
      await done;
      return "accepted";
    }
    case "prune": {
      if (ctrl.pause.kind !== "idle" || observeLibrary(entity).phase === "Expiring") return "refused";
      ctrl.clockMs = event.at;
      ctrl.pruneTouched = false;
      ctrl.allowPruneErase = event.erased;
      const outcome = await runUntilPause(entity, "prune", entity.volume.trashList());
      return outcome === "paused" || ctrl.pruneTouched ? "accepted" : "refused";
    }
    case "completePrune": {
      if (ctrl.pause.kind === "prune") {
        const { resolve, done } = ctrl.pause;
        ctrl.pause = { kind: "idle" };
        resolve(event.writeAcknowledged);
        await done;
        return "accepted";
      }
      if (ctrl.pause.kind !== "idle" || observeLibrary(entity).phase !== "Expiring") return "refused";
      ctrl.overrideRecordDelete = event.writeAcknowledged;
      await withClock(entity, entity.volume.trashList());
      return "accepted";
    }
  }
}

export const driver: Driver<TrashRow> & { [Symbol.asyncDispose](): Promise<void> } = pool.asDriver(
  dispatchEvent,
  async (key) => observeLibrary(await pool.get(key)),
);

export const options: Options<TrashRow> = { keys: [...defaultKeys] };
