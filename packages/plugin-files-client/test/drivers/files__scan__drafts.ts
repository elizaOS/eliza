// spec/files/scan/drafts.md, "Story: Save or delete a specific revision and know whether storage committed"; spec/files/scan/drafts.md, "Mutations acknowledge only the committed transaction"
import { Effect, Fiber } from "effect";
import type { Driver, Options } from "../../gen/files__scan__drafts.conformance.ts";
import type { DraftMutation, DraftTx, DraftTxPhase, DraftWriteFacts, Event } from "../../gen/files__scan__drafts.ts";
import { createScanDraftStore } from "../../src/documents/scan-draft.vibe";

interface PendingTx {
  readonly commit: () => void;
  readonly abort: () => void;
}

interface DbState {
  row: unknown;
  failOpen: boolean;
  onQueued: ((pending: PendingTx) => void) | undefined;
}

const dbs = new Map<string, DbState>();

function dbOf(name: string): DbState {
  let state = dbs.get(name);
  if (state === undefined) {
    state = { row: undefined, failOpen: false, onQueued: undefined };
    dbs.set(name, state);
  }
  return state;
}

const defer = (fn: () => void): void => {
  void Promise.resolve().then(fn);
};

const harnessIndexedDB = {
  open(name: string) {
    const state = dbOf(name);
    const request: {
      result?: unknown;
      error?: unknown;
      onupgradeneeded: (() => void) | null;
      onsuccess: (() => void) | null;
      onerror: (() => void) | null;
      onblocked: (() => void) | null;
    } = { onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
    defer(() => {
      if (state.failOpen) {
        request.error = new Error("storage-unavailable");
        request.onerror?.();
        return;
      }
      request.result = {
        close: () => undefined,
        createObjectStore: () => undefined,
        transaction: () => {
          let settled = false;
          let staged: { readonly kind: "none" } | { readonly kind: "put"; readonly value: unknown } | { readonly kind: "delete" } = { kind: "none" };
          const tx: {
            oncomplete: (() => void) | null;
            onabort: (() => void) | null;
            onerror: (() => void) | null;
            error: unknown;
            abort: () => void;
            objectStore: () => {
              get: () => { result?: unknown; onsuccess: (() => void) | null };
              put: (value: unknown) => void;
              delete: () => void;
            };
          } = {
            oncomplete: null,
            onabort: null,
            onerror: null,
            error: null,
            abort() {
              if (settled) return;
              settled = true;
              defer(() => { tx.onabort?.(); });
            },
            objectStore() {
              const notifyQueued = () => {
                const handler = state.onQueued;
                state.onQueued = undefined;
                if (handler === undefined) {
                  if (staged.kind === "put") state.row = staged.value;
                  else if (staged.kind === "delete") state.row = undefined;
                  settled = true;
                  defer(() => { tx.oncomplete?.(); });
                  return;
                }
                handler({
                  commit: () => {
                    if (settled) return;
                    settled = true;
                    if (staged.kind === "put") state.row = staged.value;
                    else if (staged.kind === "delete") state.row = undefined;
                    tx.oncomplete?.();
                  },
                  abort: () => {
                    if (settled) return;
                    settled = true;
                    tx.onabort?.();
                  },
                });
              };
              return {
                get() {
                  const getReq: { result?: unknown; onsuccess: (() => void) | null } = { result: state.row, onsuccess: null };
                  defer(() => { getReq.onsuccess?.(); });
                  return getReq;
                },
                put(value: unknown) {
                  staged = { kind: "put", value };
                  notifyQueued();
                },
                delete() {
                  staged = { kind: "delete" };
                  notifyQueued();
                },
              };
            },
          };
          return tx;
        },
      };
      request.onsuccess?.();
    });
    return request;
  },
};

const savedIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");

function installIndexedDB(): void {
  Object.defineProperty(globalThis, "indexedDB", { value: harnessIndexedDB, configurable: true, writable: true });
}

function restoreIndexedDB(): void {
  if (savedIndexedDB === undefined) Reflect.deleteProperty(globalThis, "indexedDB");
  else Object.defineProperty(globalThis, "indexedDB", savedIndexedDB);
}

interface Entity {
  readonly dbName: string;
  readonly store: ReturnType<typeof createScanDraftStore>;
  phase: DraftTxPhase;
  kind: DraftMutation;
  acknowledged: boolean;
  pending: PendingTx | undefined;
  fiber: Fiber.Fiber<boolean> | undefined;
  done: Promise<boolean>;
}

const validPage = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" });
const validStoredBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer;
const entities = new Map<string, Entity>();
const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work);

function entityOf(key: string): Entity {
  let found = entities.get(key);
  if (found === undefined) {
    const dbName = `scan-draft-driver-${key}`;
    found = {
      dbName,
      store: createScanDraftStore(dbName),
      phase: "AwaitingDraftMutation",
      kind: "SaveDraftRow",
      acknowledged: false,
      pending: undefined,
      fiber: undefined,
      done: Promise.resolve(false),
    };
    entities.set(key, found);
  }
  return found;
}

async function drain(entity: Entity): Promise<void> {
  const pending = entity.pending;
  entity.pending = undefined;
  pending?.abort();
  if (entity.fiber !== undefined) {
    await run(Fiber.interrupt(entity.fiber));
    entity.fiber = undefined;
  }
  await entity.done;
}

function seedRow(db: DbState, facts: DraftWriteFacts): void {
  if (!facts.rowPresent) {
    db.row = undefined;
    return;
  }
  const revision = facts.revisionMatches ? "rev-expected" : "rev-other";
  db.row = facts.rowDecodable
    ? { id: "document", revision, updated: 1, format: 2, pages: [{ bytes: validStoredBytes, type: "image/png" }] }
    : { id: "document", revision, updated: 1, format: 99, pages: "corrupt" };
}

async function sendQueue(entity: Entity, kind: DraftMutation, facts: DraftWriteFacts): Promise<"accepted" | "refused"> {
  if (entity.phase !== "AwaitingDraftMutation") return "refused";
  if (facts.signalAborted) return "refused";
  if (kind === "SaveDraftRow" && (!facts.snapshotAdmitted || !facts.bytesComplete)) return "refused";
  if (kind === "DeleteDraftRow" && facts.expectsAbsence) return "refused";
  const db = dbOf(entity.dbName);
  db.failOpen = false;
  seedRow(db, facts);
  let resolveQueued!: (pending: PendingTx) => void;
  const queued = new Promise<PendingTx>((resolve) => { resolveQueued = resolve; });
  db.onQueued = resolveQueued;
  let resolveDone!: (ok: boolean) => void;
  entity.done = new Promise<boolean>((resolve) => { resolveDone = resolve; });
  const expected = facts.expectsAbsence ? undefined : "rev-expected";
  const work: Effect.Effect<unknown, unknown> = kind === "SaveDraftRow"
    ? entity.store.saveScanDraft([validPage], expected)
    : entity.store.deleteScanDraft("rev-expected");
  entity.fiber = Effect.runFork(
    work.pipe(
      Effect.match({ onSuccess: () => true, onFailure: () => false }),
      Effect.tap((ok) => Effect.sync(() => { resolveDone(ok); })),
      Effect.onInterrupt(() => Effect.sync(() => { resolveDone(false); })),
    ),
  );
  const raced = await Promise.race([
    queued.then((pending) => ({ kind: "queued" as const, pending })),
    entity.done.then(() => ({ kind: "done" as const })),
  ]);
  db.onQueued = undefined;
  if (raced.kind !== "queued") return "refused";
  entity.pending = raced.pending;
  entity.phase = "DraftRequestQueued";
  entity.kind = kind;
  return "accepted";
}

async function sendCommit(entity: Entity, completed: boolean): Promise<"accepted" | "refused"> {
  if (entity.phase !== "DraftRequestQueued" || !completed || entity.pending === undefined) return "refused";
  const pending = entity.pending;
  entity.pending = undefined;
  pending.commit();
  const ok = await entity.done;
  if (!ok) throw new Error("Committed scan draft transaction failed");
  entity.phase = "DraftTxCommitted";
  entity.acknowledged = true;
  return "accepted";
}

async function sendReject(entity: Entity): Promise<"accepted" | "refused"> {
  if (entity.phase !== "AwaitingDraftMutation" && entity.phase !== "DraftRequestQueued") return "refused";
  if (entity.phase === "DraftRequestQueued" && entity.pending !== undefined) {
    const pending = entity.pending;
    entity.pending = undefined;
    pending.abort();
    await entity.done;
  } else {
    const db = dbOf(entity.dbName);
    db.failOpen = true;
    await run(entity.store.deleteScanDraft("rev-expected").pipe(Effect.catch(() => Effect.void)));
    db.failOpen = false;
  }
  entity.phase = "DraftTxRejected";
  entity.acknowledged = false;
  return "accepted";
}

async function send(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = entityOf(key);
  switch (event.type) {
    case "queueMutation": return sendQueue(entity, event.kind, event.writeFacts);
    case "observeDraftCommit": return sendCommit(entity, event.completed);
    case "rejectDraftTx": return sendReject(entity);
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

installIndexedDB();

export const driver: Driver<DraftTx> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
    dbs.clear();
  },
  dispatch: (key, event) => send(key, event),
  observe(key) {
    const entity = entityOf(key);
    return { phase: entity.phase, kind: entity.kind, acknowledged: entity.acknowledged };
  },
  async [Symbol.asyncDispose]() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
    dbs.clear();
    restoreIndexedDB();
  },
};

export const options: Options<DraftTx> = {
  keys: ["a", "b"],
};
