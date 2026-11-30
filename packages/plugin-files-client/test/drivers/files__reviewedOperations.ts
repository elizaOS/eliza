// spec/files/reviewedOperations.md, "Story: Act only on the file revision I reviewed"; spec/files/reviewedOperations.md, "Trash owns a journal entry before moving the row"
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Layer } from "effect";
import type { Driver, Options } from "../../gen/files__reviewedOperations.conformance.ts";
import type { MoveOutcome, TrashRow } from "../../gen/files__reviewedOperations.ts";
import { LibraryFailed, LibraryRefused, LibraryStore, LIBRARY_ROOT, type LibraryRow } from "../../src/storage/library.vibe";
import { libraryVolume } from "../../src/storage/library-volume.vibe";
import { FilesVolume } from "../../src/storage/volume.vibe";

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
  rows: Map<string, LibraryRow>;
  readonly fileId: string;
  now: number;
  deletedAt: number;
  closing: boolean;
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

function findTrashFolderId(rows: Map<string, LibraryRow>): string | undefined {
  for (const row of rows.values()) {
    if (row.parentId === LIBRARY_ROOT && row.directory && row.name === ".Trash-files") return row.id;
  }
  return undefined;
}

function findJournalRow(rows: Map<string, LibraryRow>): { readonly id: string; readonly row: TrashRow } | undefined {
  const trashId = findTrashFolderId(rows);
  if (trashId === undefined) return undefined;
  for (const entry of rows.values()) {
    if (entry.parentId === trashId && entry.name.endsWith(".json") && entry.bytes !== undefined) {
      const parsed = JSON.parse(new TextDecoder().decode(entry.bytes)) as { readonly row: TrashRow };
      return { id: entry.name.slice(0, -".json".length), row: parsed.row };
    }
  }
  return undefined;
}

function readState(entity: Entity): TrashRow {
  const found = findJournalRow(entity.rows);
  if (found !== undefined) {
    entity.deletedAt = found.row.deletedAt;
    return found.row;
  }
  if (entity.rows.has(entity.fileId)) {
    return { phase: "Visible", journal: false, resident: false, deletedAt: 0 };
  }
  return { phase: "Gone", journal: false, resident: false, deletedAt: entity.deletedAt };
}

function createEntity(): Entity {
  const fileId = "file-1";
  const initialRow: LibraryRow = {
    id: fileId,
    parentId: LIBRARY_ROOT,
    name: "file.txt",
    mimeType: "text/plain",
    directory: false,
    size: 5,
    revision: "rev-1",
    createdAt: 0,
    modifiedAt: 0,
    bytes: new TextEncoder().encode("hello"),
  };
  const entity: Entity = {
    rows: new Map([[fileId, initialRow]]),
    fileId,
    now: 0,
    deletedAt: 0,
    closing: false,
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

  const applyPlan = (plan: Parameters<LibraryStore.Shape["commit"]>[0]): Effect.Effect<void, LibraryFailed | LibraryRefused> =>
    Effect.suspend(() => {
      const answer = plan([...entity.rows.values()]);
      if (typeof answer === "string") {
        return Effect.fail(new LibraryRefused({ answer, message: answer }));
      }
      for (const id of answer.remove) entity.rows.delete(id);
      for (const next of answer.put) entity.rows.set(next.id, next);
      return Effect.void;
    });

  const storeLayer = Layer.succeed(LibraryStore, {
    rows: () => Effect.sync(() => [...entity.rows.values()]),
    commit: (plan) =>
      Effect.suspend(() => {
        const snapshot = [...entity.rows.values()];
        const preview = plan(snapshot);
        if (typeof preview === "string") {
          return Effect.fail(new LibraryRefused({ answer: preview, message: preview }));
        }
        const trashId = findTrashFolderId(entity.rows);
        const isMoveToTrash = !entity.closing && trashId !== undefined && preview.put.length === 1 && preview.remove.length === 0 &&
          preview.put[0].id === entity.fileId && preview.put[0].parentId === trashId;
        if (isMoveToTrash) {
          const g = makeGate<MoveOutcome>();
          entity.moveGate = g;
          entity.moveReady?.openSync(undefined);
          return Effect.flatMap(g.wait, (outcome) => {
            entity.moveGate = undefined;
            if (outcome === "MoveSucceeded") return applyPlan(plan);
            if (outcome === "MoveUnknownOutcome") return Effect.fail(new LibraryFailed({ message: "unavailable" }));
            return Effect.fail(new LibraryRefused({ answer: "LibraryStale", message: "stale" }));
          });
        }
        const isWriteMoveFailed = !entity.closing && trashId !== undefined && preview.put.length === 1 && preview.put[0].parentId === trashId &&
          preview.put[0].name.endsWith(".json") && preview.put[0].bytes !== undefined &&
          new TextDecoder().decode(preview.put[0].bytes).includes('"phase":"MoveFailed"');
        if (isWriteMoveFailed) {
          return Effect.flatMap(applyPlan(plan), () => {
            if (entity.closing) return Effect.void;
            const g = makeGate<void>();
            entity.undoGate = g;
            entity.undoReady?.openSync(undefined);
            return Effect.tap(g.wait, () => Effect.sync(() => { entity.undoGate = undefined; }));
          });
        }
        const isPruneData = preview.remove.includes(entity.fileId);
        if (isPruneData) {
          entity.pruneAttempted = true;
          if (!entity.pruneDataResult) {
            return Effect.fail(new LibraryRefused({ answer: "LibraryBatchRefused", message: "refused" }));
          }
          return applyPlan(plan);
        }
        const isEraseJournal = trashId !== undefined && preview.remove.length === 1 && preview.put.length === 0 &&
          entity.rows.get(preview.remove[0])?.parentId === trashId &&
          entity.rows.get(preview.remove[0])?.name.endsWith(".json");
        if (isEraseJournal) {
          const direct = entity.directCompleteAck;
          if (direct !== undefined) {
            entity.directCompleteAck = undefined;
            return direct ? applyPlan(plan) : Effect.fail(new LibraryFailed({ message: "unavailable" }));
          }
          if (!entity.closing && readState(entity).phase === "Expiring") {
            const g = makeGate<boolean>();
            entity.pruneInfoGate = g;
            entity.pruneInfoReady?.openSync(undefined);
            return Effect.flatMap(g.wait, (ack) => {
              entity.pruneInfoGate = undefined;
              return ack ? applyPlan(plan) : Effect.fail(new LibraryFailed({ message: "unavailable" }));
            });
          }
        }
        return applyPlan(plan);
      }),
  });

  const volumeLayer = libraryVolume().pipe(Layer.provide(storeLayer));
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
        const found = findJournalRow(entity.rows);
        if (found === undefined) return "refused";
        const outcomes = await Effect.runPromise(entity.run(Effect.flatMap(FilesVolume, (v) => v.restore([found.id]))));
        if (outcomes[0]?.status !== "restored") return "refused";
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
