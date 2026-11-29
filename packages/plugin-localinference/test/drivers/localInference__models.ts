// spec/localInference/models.md, "Story: Run a model of my choice on my device"
import { Deferred, Effect, FileSystem, Layer, ManagedRuntime, Option, Path, PlatformError, Sink, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { Driver, Options } from "../../gen/localInference__models.conformance.ts";
import type { Event, InstallPhase, LocalModels } from "../../gen/localInference__models.ts";

function installOf(state: LocalModels, id: string): InstallPhase | undefined {
  return state.models[`$${id}`]?.install ?? state.models[id]?.install;
}
import {
  EngineFailed,
  InferenceEngine,
  isCatalogId,
  openLocalModels,
  type Catalog,
  type CatalogId,
  type LocalModelsApi,
} from "../../src/index.vibe";
import { sha256 } from "../../src/digest.ts";

const GOOD_BYTES = new TextEncoder().encode("verified-local-model-weights");
const BAD_BYTES = new TextEncoder().encode("tampered-local-model-weights");
const GOOD_SHA = (() => {
  const h = sha256();
  h.update(GOOD_BYTES);
  return h.hex();
})();

const DRIVER_CATALOG: Catalog = {
  model1: {
    id: "model1",
    name: "model1-chat",
    role: "ChatRole",
    source: {
      kind: "bundle",
      manifestUrl: "https://driver.test/model1/manifest.json",
      fileBase: "https://driver.test/model1",
    },
  },
  model2: {
    id: "model2",
    name: "model2-embed",
    role: "EmbeddingRole",
    source: {
      kind: "bundle",
      manifestUrl: "https://driver.test/model2/manifest.json",
      fileBase: "https://driver.test/model2",
    },
  },
};

interface DownloadDecision {
  readonly digestMatches: boolean;
  readonly evalsPassed: boolean;
}

class VirtualFs {
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>(["/"]);
  readonly unreadablePaths = new Set<string>();

  private notFound(path: string, method: string): PlatformError.PlatformError {
    return PlatformError.systemError({ _tag: "NotFound", module: "FileSystem", method, pathOrDescriptor: path });
  }

  private denied(path: string, method: string): PlatformError.PlatformError {
    return PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method,
      pathOrDescriptor: path,
      cause: Object.assign(new Error("EACCES"), { code: "EACCES" }),
    });
  }

  layer(): Layer.Layer<FileSystem.FileSystem> {
    const files = this.files;
    const dirs = this.dirs;
    const unreadablePaths = this.unreadablePaths;
    const notFound = (path: string, method: string) => this.notFound(path, method);
    const denied = (path: string, method: string) => this.denied(path, method);
    const makeInfo = (type: "File" | "Directory", size: bigint, mode: number): FileSystem.File.Info => ({
      type,
      size: size as FileSystem.File.Info["size"],
      mtime: Option.none(),
      atime: Option.none(),
      birthtime: Option.none(),
      dev: 0n,
      ino: Option.none(),
      mode,
      nlink: Option.none(),
      uid: Option.none(),
      gid: Option.none(),
      rdev: Option.none(),
      blksize: Option.none(),
      blocks: Option.none(),
    });
    const base = FileSystem.makeNoop({
      makeDirectory: (dir) =>
        Effect.sync(() => {
          dirs.add(dir);
        }),
      stat: (file) =>
        Effect.suspend((): Effect.Effect<FileSystem.File.Info, PlatformError.PlatformError> => {
          if (unreadablePaths.has(file)) return Effect.fail(denied(file, "stat"));
          const bytes = files.get(file);
          if (bytes !== undefined) {
            return Effect.succeed(makeInfo("File", BigInt(bytes.byteLength), 0o644));
          }
          if (dirs.has(file)) {
            return Effect.succeed(makeInfo("Directory", 0n, 0o755));
          }
          return Effect.fail(notFound(file, "stat"));
        }),
      readFileString: (file) =>
        Effect.suspend(() => {
          if (unreadablePaths.has(file)) return Effect.fail(denied(file, "readFileString"));
          const bytes = files.get(file);
          if (bytes === undefined) return Effect.fail(notFound(file, "readFileString"));
          return Effect.succeed(new TextDecoder().decode(bytes));
        }),
      writeFileString: (file, data) =>
        Effect.sync(() => {
          files.set(file, new TextEncoder().encode(data));
        }),
      rename: (from, to) =>
        Effect.suspend(() => {
          const bytes = files.get(from);
          if (bytes === undefined) return Effect.fail(notFound(from, "rename"));
          files.delete(from);
          files.set(to, bytes);
          return Effect.void;
        }),
      remove: (target, options) =>
        Effect.sync(() => {
          files.delete(target);
          dirs.delete(target);
          if (options?.recursive) {
            const prefix = target.endsWith("/") ? target : `${target}/`;
            for (const key of [...files.keys()]) {
              if (key.startsWith(prefix)) files.delete(key);
            }
            for (const key of [...dirs]) {
              if (key.startsWith(prefix)) dirs.delete(key);
            }
          }
        }),
      stream: (file) =>
        Stream.unwrap(
          Effect.suspend(() => {
            if (unreadablePaths.has(file)) return Effect.fail(denied(file, "stream"));
            const bytes = files.get(file);
            if (bytes === undefined) return Effect.fail(notFound(file, "stream"));
            return Effect.succeed(Stream.succeed(bytes));
          }),
        ),
      sink: (file) =>
        Sink.unwrap(
          Effect.sync(() => {
            const chunks: Uint8Array[] = [];
            return Sink.forEach((chunk: Uint8Array) =>
              Effect.sync(() => {
                chunks.push(chunk);
              }),
            ).pipe(
              Sink.mapEffect(() =>
                Effect.sync(() => {
                  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
                  const merged = new Uint8Array(total);
                  let offset = 0;
                  for (const c of chunks) {
                    merged.set(c, offset);
                    offset += c.byteLength;
                  }
                  files.set(file, merged);
                }),
              ),
            );
          }),
        ),
    });
    return Layer.succeed(FileSystem.FileSystem, base);
  }
}

class ModelsHarness {
  readonly vfs = new VirtualFs();
  readonly downloadGates = new Map<CatalogId, Deferred.Deferred<DownloadDecision>>();
  readonly downloadDecisions = new Map<CatalogId, DownloadDecision>();
  loadGate: Deferred.Deferred<boolean> | null = null;
  readonly runtime: ManagedRuntime.ManagedRuntime<
    FileSystem.FileSystem | Path.Path | HttpClient.HttpClient | InferenceEngine,
    never
  >;
  api: LocalModelsApi | null = null;
  readonly stateDir = "/state";
  readonly assignmentsFile = "/state/local-inference/assignments.json";
  savedAssignmentsBackup: Uint8Array | undefined;

  constructor() {
    const downloadGates = this.downloadGates;
    const downloadDecisions = this.downloadDecisions;
    const setLoadGate = (gate: Deferred.Deferred<boolean>) => {
      this.loadGate = gate;
    };
    const httpClient = HttpClient.make((request) =>
      Effect.gen(function* () {
        const match = /^https:\/\/driver\.test\/(model1|model2)\/(manifest\.json|weights\.bin)$/.exec(request.url);
        if (!match) {
          return HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }));
        }
        const id: CatalogId = match[1] === "model1" ? "model1" : "model2";
        const part = match[2];
        if (part === "manifest.json") {
          const gate = downloadGates.get(id);
          const decision = gate !== undefined
            ? yield* Deferred.await(gate)
            : { digestMatches: true, evalsPassed: true };
          downloadDecisions.set(id, decision);
          const manifest = {
            id: DRIVER_CATALOG[id].name,
            tier: "2b",
            files: { text: [{ path: "weights.bin", sha256: GOOD_SHA }], voice: [], asr: [] },
            evals: { textEval: { score: 0.9, passed: decision.evalsPassed } },
          };
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(manifest), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        const decision = downloadDecisions.get(id) ?? { digestMatches: true, evalsPassed: true };
        const bytes = decision.digestMatches ? GOOD_BYTES : BAD_BYTES;
        return HttpClientResponse.fromWeb(request, new Response(bytes, { status: 200 }));
      }),
    );

    const engine: InferenceEngine.Shape = {
      load: () =>
        Effect.gen(function* () {
          const gate = yield* Deferred.make<boolean>();
          setLoadGate(gate);
          const ok = yield* Deferred.await(gate);
          if (!ok) {
            return yield* Effect.fail(new EngineFailed({ capability: "text", reason: "load failed" }));
          }
        }),
      unload: () => Effect.void,
      warmEmbedding: () => Effect.void,
      embed: () => Effect.fail(new EngineFailed({ capability: "embedding", reason: "unused" })),
      speechReady: () => Effect.succeed({ synthesis: false, transcription: false }),
      synthesize: () => Effect.fail(new EngineFailed({ capability: "synthesis", reason: "unused" })),
      transcribe: () => Effect.fail(new EngineFailed({ capability: "transcription", reason: "unused" })),
      scoreEndOfTurn: () => Effect.succeed({ available: true, complete: true, probability: 1 }),
    };

    const mergedLayer = Layer.mergeAll(
      Path.layer,
      this.vfs.layer(),
      Layer.succeed(HttpClient.HttpClient, httpClient),
      Layer.succeed(InferenceEngine, engine),
    );
    this.runtime = ManagedRuntime.make(mergedLayer);
  }

  async ensureOpen(): Promise<LocalModelsApi> {
    if (this.api === null) {
      this.api = await this.runtime.runPromise(openLocalModels(this.stateDir, DRIVER_CATALOG));
    }
    return this.api;
  }

  private async waitUntil(predicate: (state: LocalModels) => boolean): Promise<void> {
    const api = await this.ensureOpen();
    for (let i = 0; i < 200; i += 1) {
      const current = await this.runtime.runPromise(api.state());
      if (predicate(current)) return;
      await this.runtime.runPromise(Effect.yieldNow);
    }
  }

  async dispatch(event: Event): Promise<"accepted" | "refused"> {
    const api = await this.ensureOpen();

    if (event.type === "startDownload") {
      if (!isCatalogId(event.modelId)) return "refused";
      const previousGate = this.downloadGates.get(event.modelId);
      const gate = await this.runtime.runPromise(Deferred.make<DownloadDecision>());
      if (previousGate === undefined) {
        this.downloadGates.set(event.modelId, gate);
      }
      const outcome = await this.runtime.runPromise(
        Effect.match(api.download(event.modelId), {
          onFailure: () => "refused" as const,
          onSuccess: () => "accepted" as const,
        }),
      );
      if (outcome === "refused" && previousGate === undefined) {
        this.downloadGates.delete(event.modelId);
      }
      return outcome;
    }

    if (event.type === "cancelDownload") {
      if (!isCatalogId(event.modelId)) return "refused";
      const before = await this.runtime.runPromise(api.state());
      const wasDownloading = installOf(before, event.modelId) === "Downloading";
      const outcome = await this.runtime.runPromise(
        Effect.match(api.cancelDownload(event.modelId), {
          onFailure: () => "refused" as const,
          onSuccess: () => "accepted" as const,
        }),
      );
      if (!wasDownloading || outcome === "refused") return "refused";
      this.downloadGates.delete(event.modelId);
      await this.waitUntil((s) => installOf(s, event.modelId) !== "Downloading");
      return outcome;
    }

    if (event.type === "finishDownload") {
      if (!isCatalogId(event.modelId)) return "refused";
      const gate = this.downloadGates.get(event.modelId);
      const before = await this.runtime.runPromise(api.state());
      if (gate === undefined || installOf(before, event.modelId) !== "Downloading") {
        return "refused";
      }
      await this.runtime.runPromise(
        Deferred.succeed(gate, {
          digestMatches: event.digestMatches,
          evalsPassed: event.evalsPassed,
        }),
      );
      await this.waitUntil((s) => installOf(s, event.modelId) !== "Downloading");
      this.downloadGates.delete(event.modelId);
      return "accepted";
    }

    if (event.type === "assignModel") {
      if (!isCatalogId(event.modelId)) return "refused";
      return this.runtime.runPromise(
        Effect.match(api.assign(event.slot, event.modelId), {
          onFailure: () => "refused" as const,
          onSuccess: () => "accepted" as const,
        }),
      );
    }

    if (event.type === "clearAssignment") {
      return this.runtime.runPromise(
        Effect.match(api.assign(event.slot, undefined), {
          onFailure: () => "refused" as const,
          onSuccess: () => "accepted" as const,
        }),
      );
    }

    if (event.type === "assignmentsUnreadable") {
      const before = await this.runtime.runPromise(api.state());
      const prev = this.vfs.files.get(this.assignmentsFile);
      if (before.assignmentsReadable) {
        this.savedAssignmentsBackup = prev;
      }
      this.vfs.files.set(this.assignmentsFile, new TextEncoder().encode("{corrupt"));
      const outcome = await this.runtime.runPromise(
        Effect.match(api.checkAssignments(), {
          onFailure: (err) => (err._tag === "AssignmentsUnreadable" ? ("accepted" as const) : ("refused" as const)),
          onSuccess: () => "refused" as const,
        }),
      );
      if (outcome === "refused" && before.assignmentsReadable) {
        if (prev !== undefined) this.vfs.files.set(this.assignmentsFile, prev);
        else this.vfs.files.delete(this.assignmentsFile);
      }
      return outcome;
    }

    if (event.type === "assignmentsRepaired") {
      const before = await this.runtime.runPromise(api.state());
      if (before.assignmentsReadable) return "refused";
      if (this.savedAssignmentsBackup !== undefined) {
        this.vfs.files.set(this.assignmentsFile, this.savedAssignmentsBackup);
      } else {
        this.vfs.files.delete(this.assignmentsFile);
      }
      return this.runtime.runPromise(
        Effect.match(api.repairAssignments(), {
          onFailure: () => "refused" as const,
          onSuccess: () => "accepted" as const,
        }),
      );
    }

    if (event.type === "activateModel") {
      if (!isCatalogId(event.modelId)) return "refused";
      const previousGate = this.loadGate;
      const outcome = await this.runtime.runPromise(
        Effect.match(api.activate(event.modelId), {
          onFailure: () => "refused" as const,
          onSuccess: () => "accepted" as const,
        }),
      );
      if (outcome === "accepted") {
        for (let i = 0; i < 100 && (this.loadGate === null || this.loadGate === previousGate); i += 1) {
          await this.runtime.runPromise(Effect.yieldNow);
        }
      }
      return outcome;
    }

    if (event.type === "finishLoading") {
      const before = await this.runtime.runPromise(api.state());
      if (before.activeStatus !== "ActiveLoading" || this.loadGate === null) return "refused";
      const gate = this.loadGate;
      this.loadGate = null;
      await this.runtime.runPromise(Deferred.succeed(gate, event.loaded));
      await this.waitUntil((s) => s.activeStatus !== "ActiveLoading");
      return "accepted";
    }

    if (event.type === "deactivateModel") {
      const outcome = await this.runtime.runPromise(
        Effect.match(api.deactivate(), {
          onFailure: () => "refused" as const,
          onSuccess: () => "accepted" as const,
        }),
      );
      if (outcome === "accepted") {
        this.loadGate = null;
      }
      return outcome;
    }

    if (event.type === "uninstallModel") {
      if (!isCatalogId(event.modelId)) return "refused";
      return this.runtime.runPromise(
        Effect.match(api.uninstall(event.modelId), {
          onFailure: () => "refused" as const,
          onSuccess: () => "accepted" as const,
        }),
      );
    }

    if (event.type === "modelUnreadable") {
      if (!isCatalogId(event.modelId)) return "refused";
      const model = DRIVER_CATALOG[event.modelId];
      const modelDir = `/state/local-inference/models/${model.name}`;
      this.vfs.unreadablePaths.add(modelDir);
      const outcome = await this.runtime.runPromise(
        Effect.match(api.checkModel(event.modelId), {
          onFailure: () => "refused" as const,
          onSuccess: () => "accepted" as const,
        }),
      );
      if (outcome === "refused") {
        this.vfs.unreadablePaths.delete(modelDir);
      }
      return outcome;
    }

    return "refused";
  }

  async observe(): Promise<LocalModels> {
    const api = await this.ensureOpen();
    return this.runtime.runPromise(api.state());
  }

  async dispose(): Promise<void> {
    if (this.api !== null) {
      await this.runtime.runPromise(this.api.close());
      this.api = null;
    }
    await this.runtime.dispose();
  }
}

const harnesses = new Map<string, ModelsHarness>();

function harnessOf(key: string): ModelsHarness {
  let existing = harnesses.get(key);
  if (existing === undefined) {
    existing = new ModelsHarness();
    harnesses.set(key, existing);
  }
  return existing;
}

export const driver: Driver & AsyncDisposable = {
  async reset() {
    for (const h of harnesses.values()) {
      await h.dispose();
    }
    harnesses.clear();
  },

  async dispatch(key: string, event: Event) {
    return harnessOf(key).dispatch(event);
  },

  async observe(key: string): Promise<LocalModels> {
    return harnessOf(key).observe();
  },

  async [Symbol.asyncDispose]() {
    for (const h of harnesses.values()) {
      await h.dispose();
    }
    harnesses.clear();
  },
};

export const options: Options = { keys: ["a", "b"], steps: 20 };
