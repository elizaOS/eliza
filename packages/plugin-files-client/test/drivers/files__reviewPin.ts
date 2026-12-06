// spec/files/reviewPin.md, "Story: Change only the file I reviewed"; spec/files/reviewPin.md, "The review pins the identity it displayed, and a stale completion changes nothing"; spec/files/reviewPin.md, "One dispatch changes the reviewed object or nothing"
import { Effect, Fiber, Layer } from "effect";
import type { Driver, Options } from "../../gen/files__reviewPin.conformance.ts";
import type { Event, FilesReview } from "../../gen/files__reviewPin.ts";
import { FILES_CAPABILITY, FILES_SHOWN_TARGET_CAPABILITY, FilesOperationRefused, type FilesAgentRunner } from "../../src/contract.vibe";
import { LibraryRefused, LibraryStore, LIBRARY_ROOT, type LibraryPlan, type LibraryRefusal, type LibraryRow } from "../../src/storage/library.vibe";
import { importLibraryFile, libraryVolume } from "../../src/storage/library-volume.vibe";
import { filesReviews, type FilesReviewItem } from "../../src/storage/review.vibe";
import { FilesVolume } from "../../src/storage/volume.vibe";

type Reviews = Effect.Success<ReturnType<typeof filesReviews>>;
type Volume = FilesVolume["Service"];

interface PendingReview {
  readonly release: () => void;
  readonly done: Promise<FilesReviewItem | undefined>;
  readonly fiber: Fiber.Fiber<FilesReviewItem>;
}

interface Entity {
  readonly rows: Map<string, LibraryRow>;
  readonly storeLayer: Layer.Layer<LibraryStore>;
  readonly volume: Volume;
  readonly reviews: Reviews;
  readonly pending: Map<number, PendingReview>;
  token0: string;
  latest: number;
  pin: number;
  displayed: number;
  proposalToken: number;
  file: number;
  dispatched: boolean;
  dispatchToken: number;
  appliedFile: number;
  awaitingReview: { readonly onRelease: (release: () => void) => void; readonly notify: () => void } | undefined;
}

const itemPath = "Download/item.txt";
const encoder = new TextEncoder();
const capabilities = [FILES_CAPABILITY, FILES_SHOWN_TARGET_CAPABILITY];
const entities = new Map<string, Entity>();
const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work);

function cloneRow(row: LibraryRow): LibraryRow {
  return row.bytes === undefined ? { ...row } : { ...row, bytes: row.bytes.slice() };
}

function applyPlan(rows: Map<string, LibraryRow>, plan: LibraryPlan): void {
  for (const id of plan.remove) rows.delete(id);
  for (const row of plan.put) rows.set(row.id, cloneRow(row));
}

async function createEntity(): Promise<Entity> {
  const rows = new Map<string, LibraryRow>();
  const storeLayer = Layer.succeed(LibraryStore, {
    rows: () => Effect.sync(() => [...rows.values()].map(cloneRow)),
    commit: (plan: (all: readonly LibraryRow[]) => LibraryPlan | LibraryRefusal) => Effect.suspend(() => {
      const answer = plan([...rows.values()].map(cloneRow));
      if (typeof answer === "string") return Effect.fail(new LibraryRefused({ answer, message: answer }));
      applyPlan(rows, answer);
      return Effect.void;
    }),
  });
  const volume = await run(
    Effect.gen(function* () { return yield* FilesVolume; }).pipe(Effect.provide(libraryVolume().pipe(Layer.provide(storeLayer)))),
  );
  await run(volume.createFolder("", "Download"));
  await run(Effect.provide(importLibraryFile("Download", { name: "item.txt", mimeType: "text/plain", bytes: encoder.encode("v0") }), storeLayer));
  const initialTokens = await run(volume.reviewedIdentities([itemPath]));
  const holder: { entity?: Entity } = {};
  const runner: FilesAgentRunner = {
    shownPaths: () => Effect.succeed([itemPath]),
    reviewedIdentities: (paths) => Effect.flatMap(
      Effect.promise(() => new Promise<void>((resolve) => {
        const entity = holder.entity!;
        const waiting = entity.awaitingReview;
        entity.awaitingReview = undefined;
        if (waiting === undefined) {
          resolve();
          return;
        }
        waiting.onRelease(resolve);
        waiting.notify();
      })),
      () => volume.reviewedIdentities(paths).pipe(
        Effect.mapError((failure) => new FilesOperationRefused({ input: paths, reason: failure.message })),
      ),
    ),
    run: () => Effect.succeed({ status: "succeeded", summary: "" }),
  };
  const reviews = await run(filesReviews(runner, capabilities));
  const entity: Entity = {
    rows,
    storeLayer,
    volume,
    reviews,
    pending: new Map(),
    token0: initialTokens[0],
    latest: 0,
    pin: -1,
    displayed: -1,
    proposalToken: -1,
    file: 0,
    dispatched: false,
    dispatchToken: -1,
    appliedFile: -1,
    awaitingReview: undefined,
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
  for (const item of entity.pending.values()) {
    item.release();
    await run(Fiber.interrupt(item.fiber));
    await item.done;
  }
  entity.pending.clear();
}

async function sendStartReview(entity: Entity): Promise<"accepted" | "refused"> {
  if (entity.dispatched) {
    const item = await run(entity.reviews.review("p1", "d1", { type: "files_trash", paths: [itemPath] }));
    if (item.kind !== "notice") throw new Error("Dispatched review unexpectedly returned a card");
    return "refused";
  }
  const id = entity.latest + 1;
  let resolvePaused!: () => void;
  const paused = new Promise<void>((resolve) => { resolvePaused = resolve; });
  let releaseGate: (() => void) | undefined;
  entity.awaitingReview = { onRelease: (fn) => { releaseGate = fn; }, notify: resolvePaused };
  let resolveDone!: (item: FilesReviewItem | undefined) => void;
  const done = new Promise<FilesReviewItem | undefined>((resolve) => { resolveDone = resolve; });
  const fiber = Effect.runFork(
    entity.reviews.review("p1", "d1", { type: "files_trash", paths: [itemPath] }).pipe(
      Effect.tap((item) => Effect.sync(() => { resolveDone(item); })),
      Effect.onInterrupt(() => Effect.sync(() => { resolveDone(undefined); })),
    ),
  );
  entity.pending.set(id, { release: () => { releaseGate?.(); }, done, fiber });
  const raced = await Promise.race([paused.then(() => "paused" as const), done.then(() => "done" as const)]);
  entity.awaitingReview = undefined;
  if (raced !== "paused") {
    entity.pending.delete(id);
    return "refused";
  }
  entity.latest = id;
  return "accepted";
}

async function sendIdentityReturns(entity: Entity, review: number): Promise<"accepted" | "refused"> {
  if (review < 1 || review > entity.latest) return "refused";
  const pending = entity.pending.get(review);
  if (pending === undefined) return "accepted";
  entity.pending.delete(review);
  pending.release();
  const result = await pending.done;
  if (result?.kind === "card" && result.operation.type === "files_trash" && result.operation.reviewed !== undefined) {
    const token = result.operation.reviewed[0] === entity.token0 ? 0 : 1;
    entity.pin = token;
    entity.displayed = token;
    entity.proposalToken = token;
  }
  return "accepted";
}

function sendReplaceFile(entity: Entity): "accepted" | "refused" {
  if (entity.file !== 0) return "refused";
  let downloadId: string | undefined;
  for (const row of entity.rows.values()) {
    if (row.parentId === LIBRARY_ROOT && row.name === "Download" && row.directory) {
      downloadId = row.id;
      break;
    }
  }
  for (const [id, row] of entity.rows) {
    if (row.parentId === downloadId && row.name === "item.txt") {
      entity.rows.set(id, { ...row, revision: `${row.revision}-replaced`, bytes: encoder.encode("v1"), size: 2 });
    }
  }
  entity.file = 1;
  return "accepted";
}

async function sendDispatchChange(entity: Entity): Promise<"accepted" | "refused"> {
  const approved = await run(entity.reviews.approved("p1", "d1"));
  if (approved === undefined || approved.type !== "files_trash") return "refused";
  const outcomes = await run(entity.volume.trash(approved));
  entity.dispatched = true;
  entity.dispatchToken = entity.proposalToken;
  entity.appliedFile = outcomes[0]?.status === "trashed" ? entity.file : -1;
  return "accepted";
}

async function send(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = await entityOf(key);
  switch (event.type) {
    case "startReview": return sendStartReview(entity);
    case "identityReturns": return sendIdentityReturns(entity, event.review);
    case "replaceFile": return sendReplaceFile(entity);
    case "dispatchChange": return sendDispatchChange(entity);
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

export const driver: Driver<FilesReview> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
  },
  dispatch: (key, event) => send(key, event),
  async observe(key) {
    const entity = await entityOf(key);
    return {
      latest: entity.latest,
      pin: entity.pin,
      displayed: entity.displayed,
      proposalToken: entity.proposalToken,
      file: entity.file,
      dispatched: entity.dispatched,
      dispatchToken: entity.dispatchToken,
      appliedFile: entity.appliedFile,
    };
  },
  async [Symbol.asyncDispose]() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
  },
};

export const options: Options<FilesReview> = {
  keys: ["a", "b"],
};
