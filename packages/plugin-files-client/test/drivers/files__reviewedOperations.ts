// spec/files/reviewedOperations.md, "Story: Act only on the file revision I reviewed"; spec/files/reviewedOperations.md, "Trash owns a journal entry before moving the row"
import { Clock, Effect, Layer } from "effect";
import type { Driver, Options } from "../../gen/files__reviewedOperations.conformance.ts";
import type { Event, MoveOutcome, TrashPhase, TrashRow } from "../../gen/files__reviewedOperations.ts";
import { LibraryFailed, LibraryRefused, LibraryStore, LIBRARY_ROOT, type LibraryPlan, type LibraryRefusal, type LibraryRow } from "../../src/storage/library.vibe";
import { importLibraryFile, libraryVolume } from "../../src/storage/library-volume.vibe";
import { TRASH } from "../../src/storage/trash-journal.vibe";
import { FilesVolume } from "../../src/storage/volume.vibe";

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
  pauseNextRowsRead: boolean;
  pauseNextRecordDelete: boolean;
  nextRecordDeleteSucceeds: boolean | undefined;
  onBeforeMove: (() => void) | undefined;
  onBeforeUndo: (() => void) | undefined;
  onBeforeCompletePrune: (() => void) | undefined;
  activeDone: Promise<void>;
}

interface Entity {
  readonly rows: Map<string, LibraryRow>;
  readonly storeLayer: Layer.Layer<LibraryStore>;
  readonly volume: Volume;
  readonly clock: Clock.Clock;
  readonly control: Control;
}

const mismatchedToken = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const itemPath = "Download/item.txt";
const missingPath = "Download/missing.txt";
const invalidPath = "../escape.txt";
const trashPath = `${TRASH}/item.txt`;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const entities = new Map<string, Entity>();

function deferred<A>(): Deferred<A> {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((res) => { resolve = res; });
  return { promise, resolve };
}

function isTrashPhase(value: unknown): value is TrashPhase {
  return value === "Visible" || value === "Journaled" || value === "InTrash" || value === "MoveFailed" || value === "MoveUnknown" || value === "Expiring" || value === "Gone";
}

function parseTrashRow(bytes: Uint8Array | undefined): TrashRow | undefined {
  if (bytes === undefined) return undefined;
  const parsed: unknown = JSON.parse(decoder.decode(bytes));
  if (typeof parsed !== "object" || parsed === null || !("row" in parsed)) return undefined;
  const row = parsed.row;
  if (typeof row !== "object" || row === null) return undefined;
  if (!("phase" in row) || !("journal" in row) || !("resident" in row) || !("deletedAt" in row)) return undefined;
  if (!isTrashPhase(row.phase) || typeof row.journal !== "boolean" || typeof row.resident !== "boolean" || typeof row.deletedAt !== "number") return undefined;
  return { phase: row.phase, journal: row.journal, resident: row.resident, deletedAt: row.deletedAt };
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

function trashRecordId(rows: Map<string, LibraryRow>): string | undefined {
  const trashId = trashFolderId(rows);
  if (trashId === undefined) return undefined;
  const records = [...rows.values()].filter((row) => row.parentId === trashId && row.name.endsWith(".json"));
  if (records.length !== 1) return undefined;
  return records[0].name.slice(0, -".json".length);
}

function freshControl(): Control {
  return {
    now: 0,
    gate: { kind: "idle" },
    cancelling: false,
    prunedDeletedAt: 0,
    pruneHit: false,
    pruneErase: false,
    pauseNextRowsRead: false,
    pauseNextRecordDelete: false,
    nextRecordDeleteSucceeds: undefined,
    onBeforeMove: undefined,
    onBeforeUndo: undefined,
    onBeforeCompletePrune: undefined,
    activeDone: Promise.resolve(),
  };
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

async function seedStore(entity: Entity): Promise<void> {
  entity.rows.clear();
  await runOf(entity, entity.volume.createFolder("", "Download"));
  const fileBytes = encoder.encode("reviewed file");
  await runOf(entity, Effect.provide(importLibraryFile("Download", { name: "item.txt", mimeType: "text/plain", bytes: fileBytes }), entity.storeLayer));
}

function inspectPlan(rows: Map<string, LibraryRow>, answer: LibraryPlan): {
  readonly movingToTrash: boolean;
  readonly writtenJournal: TrashRow | undefined;
  readonly deletingTrashData: boolean;
  readonly deletingTrashRecord: boolean;
} {
  const trashId = trashFolderId(rows);
  if (trashId === undefined) {
    return { movingToTrash: false, writtenJournal: undefined, deletingTrashData: false, deletingTrashRecord: false };
  }
  const movingToTrash = answer.put.some((row) => row.parentId === trashId && !row.name.endsWith(".json"));
  const journalRow = answer.put.find((row) => row.parentId === trashId && row.name.endsWith(".json"));
  const writtenJournal = journalRow === undefined ? undefined : parseTrashRow(journalRow.bytes);
  let deletingTrashData = false;
  let deletingTrashRecord = false;
  for (const id of answer.remove) {
    const existing = rows.get(id);
    if (existing !== undefined && existing.parentId === trashId) {
      if (existing.name.endsWith(".json")) deletingTrashRecord = true;
      else deletingTrashData = true;
    }
  }
  return { movingToTrash, writtenJournal, deletingTrashData, deletingTrashRecord };
}

async function createEntity(): Promise<Entity> {
  const rows = new Map<string, LibraryRow>();
  const control = freshControl();
  const clock = makeClock(control);

  const storeLayer = Layer.succeed(LibraryStore, {
    rows: () => {
      if (control.pauseNextRowsRead) {
        control.pauseNextRowsRead = false;
        if (!control.cancelling) {
          return Effect.map(
            Effect.promise(() => {
              const wait = deferred<void>();
              control.gate = { kind: "beforeUndo", release: () => wait.resolve(), done: control.activeDone };
              const notify = control.onBeforeUndo;
              control.onBeforeUndo = undefined;
              notify?.();
              return wait.promise;
            }),
            () => snapshotOf(rows),
          );
        }
      }
      return Effect.sync(() => snapshotOf(rows));
    },
    commit: (plan: (all: readonly LibraryRow[]) => LibraryPlan | LibraryRefusal) => Effect.suspend((): Effect.Effect<void, LibraryFailed | LibraryRefused> => {
      const answer = plan(snapshotOf(rows));
      if (typeof answer === "string") {
        return Effect.fail(new LibraryRefused({ answer, message: answer }));
      }
      const kind = inspectPlan(rows, answer);
      if (kind.movingToTrash) {
        if (control.cancelling) return Effect.fail(new LibraryRefused({ answer: "LibraryStale", message: "The move was refused before committing." }));
        return Effect.flatMap(
          Effect.promise(() => {
            const wait = deferred<MoveOutcome>();
            control.gate = { kind: "beforeMove", release: wait.resolve, done: control.activeDone };
            const notify = control.onBeforeMove;
            control.onBeforeMove = undefined;
            notify?.();
            return wait.promise;
          }),
          (outcome): Effect.Effect<void, LibraryFailed | LibraryRefused> => outcome === "MoveSucceeded"
            ? Effect.sync(() => { applyPlan(rows, answer); })
            : outcome === "MoveUnknownOutcome"
              ? Effect.fail(new LibraryFailed({ message: "Simulated unknown move outcome" }))
              : Effect.fail(new LibraryRefused({ answer: "LibraryStale", message: "The move was refused before committing." })),
        );
      }
      if (kind.deletingTrashData) {
        control.pruneHit = true;
        return control.pruneErase
          ? Effect.sync(() => { applyPlan(rows, answer); })
          : Effect.fail(new LibraryFailed({ message: "Simulated erase failure" }));
      }
      if (kind.deletingTrashRecord) {
        if (control.pauseNextRecordDelete) {
          control.pauseNextRecordDelete = false;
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
              (acknowledged) => acknowledged
                ? Effect.sync(() => { applyPlan(rows, answer); })
                : Effect.fail(new LibraryFailed({ message: "Simulated record cleanup failure" })),
            );
          }
        }
        if (control.nextRecordDeleteSucceeds !== undefined) {
          const allow = control.nextRecordDeleteSucceeds;
          control.nextRecordDeleteSucceeds = undefined;
          return allow
            ? Effect.sync(() => { applyPlan(rows, answer); })
            : Effect.fail(new LibraryFailed({ message: "Simulated record cleanup failure" }));
        }
      }
      return Effect.sync(() => {
        applyPlan(rows, answer);
        const written = kind.writtenJournal;
        if (written !== undefined) {
          if (written.phase === "MoveFailed" && !control.cancelling) control.pauseNextRowsRead = true;
          if (written.phase === "Expiring") {
            control.prunedDeletedAt = written.deletedAt;
            if (!control.cancelling) control.pauseNextRecordDelete = true;
          }
        }
      });
    }),
  });

  const volume = await Effect.runPromise(
    Effect.gen(function* () { return yield* FilesVolume; }).pipe(Effect.provide(libraryVolume().pipe(Layer.provide(storeLayer)))),
  );
  const entity: Entity = { rows, storeLayer, volume, clock, control };
  await seedStore(entity);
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

function hasVisibleItem(rows: Map<string, LibraryRow>): boolean {
  let downloadId: string | undefined;
  for (const row of rows.values()) {
    if (row.parentId === LIBRARY_ROOT && row.name === "Download" && row.directory) {
      downloadId = row.id;
      break;
    }
  }
  if (downloadId === undefined) return false;
  for (const row of rows.values()) {
    if (row.parentId === downloadId && row.name === "item.txt" && !row.directory) return true;
  }
  return false;
}

function storeRow(entity: Entity): TrashRow {
  const trashId = trashFolderId(entity.rows);
  const children = trashId === undefined ? [] : [...entity.rows.values()].filter((row) => row.parentId === trashId);
  const records = children.filter((row) => row.name.endsWith(".json"));
  const payloads = children.filter((row) => !row.name.endsWith(".json"));
  if (records.length > 1) throw new Error(`Expected at most one trash journal, found ${records.length}`);
  if (records.length === 1) {
    const id = records[0].name.slice(0, -".json".length);
    const row = parseTrashRow(records[0].bytes);
    if (row === undefined) throw new Error(`Corrupt trash journal ${records[0].name}`);
    const resident = payloads.some((payload) => payload.name === id);
    if (row.resident !== resident || !row.journal) {
      throw new Error(`Journal ${JSON.stringify(row)} disagrees with store residency ${String(resident)}`);
    }
    return { phase: row.phase, journal: true, resident, deletedAt: row.deletedAt };
  }
  if (payloads.length > 0) {
    throw new Error(`Orphan trash payload without journal: ${payloads.map((row) => row.name).join(", ")}`);
  }
  if (hasVisibleItem(entity.rows)) {
    return { phase: "Visible", journal: false, resident: false, deletedAt: 0 };
  }
  return { phase: "Gone", journal: false, resident: false, deletedAt: entity.control.prunedDeletedAt };
}

function targetFor(row: Extract<Event, { type: "journal" }>["row"]): string {
  if (!row.validPath) return invalidPath;
  if (!row.currentOwner) return trashPath;
  if (!row.pathExists) return missingPath;
  return itemPath;
}

async function sendJournal(entity: Entity, event: Extract<Event, { type: "journal" }>): Promise<"accepted" | "refused"> {
  const { control } = entity;
  if (control.gate.kind !== "idle" || event.op !== "Trash" || event.at < 0) return "refused";
  if (storeRow(entity).phase === "MoveUnknown") return "refused";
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
  const id = trashRecordId(entity.rows);
  if (id === undefined) return "refused";
  const outcomes = await runOf(entity, entity.volume.restore([id]));
  return outcomes[0]?.status === "restored" ? "accepted" : "refused";
}

async function sendPrune(entity: Entity, event: Extract<Event, { type: "prune" }>): Promise<"accepted" | "refused"> {
  const { control } = entity;
  if (control.gate.kind !== "idle") return "refused";
  if (storeRow(entity).phase === "Expiring") return "refused";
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
  if (storeRow(entity).phase !== "Expiring") return "refused";
  control.nextRecordDeleteSucceeds = event.writeAcknowledged;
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
      Object.assign(entity.control, freshControl());
      await seedStore(entity);
    }
  },
  dispatch: (key, event) => send(key, event),
  observe: async (key) => storeRow(await entityOf(key)),
  async [Symbol.asyncDispose]() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
  },
};

export const options: Options<TrashRow> = {
  keys: ["a", "b"],
};
