// spec/localInference/models.md, "Story: Run a model of my choice on my device"; spec/localInference/models.md, "Only a model in the curated catalog is downloaded, and only when it is not already present"; spec/localInference/models.md, "A download is installed only when every file matches its published digest"; spec/localInference/models.md, "A slot is assigned only to an installed model whose role serves it, one slot per change"; spec/localInference/models.md, "An unreadable assignment record is reported, never rewritten from empty"; spec/localInference/models.md, "Only an installed model whose evaluations passed is activated"; spec/localInference/models.md, "Removing a model first unloads it and clears every slot that named it"; spec/localInference/models.md, "A model whose files cannot be read is reported unreadable, never as absent"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Deferred, Effect, Layer, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { Driver, Options } from "../../gen/localInference__models.conformance.ts";
import type { Event, LocalModels } from "../../gen/localInference__models.ts";
import { curatedModels, isCatalogId, type Catalog, type CatalogId } from "../../src/catalog.vibe";
import { EngineFailed, InferenceEngine } from "../../src/engine.vibe";
import { openLocalModels, type LocalModelsApi } from "../../src/models.vibe";
import { digestOf } from "../support/hub.ts";

interface FinishPlan {
  readonly digestMatches: boolean;
  readonly evalsPassed: boolean;
}

interface Entity {
  readonly dir: string;
  readonly models: LocalModelsApi;
  readonly downloads: Map<CatalogId, Deferred.Deferred<FinishPlan>>;
  loadGate: Deferred.Deferred<boolean> | undefined;
}

const textWeights = "driver chat weights";
const embeddingWeights = "driver embedding weights";
const piiRouterWeights = "driver pii router weights";
const piiDetectorWeights = "driver pii detector weights";

const testCatalog: Catalog = {
  model1: { ...curatedModels.model1, source: { kind: "bundle", manifestUrl: "https://hub.test/e2b/eliza-1.manifest.json", fileBase: "https://hub.test/e2b" } },
  model2: {
    ...curatedModels.model2,
    source: { kind: "bundle", manifestUrl: "https://hub.test/bge/bge.manifest.json", fileBase: "https://hub.test/bge" },
  },
  model3: {
    ...curatedModels.model3,
    source: { kind: "bundle", manifestUrl: "https://hub.test/pii-router/router.manifest.json", fileBase: "https://hub.test/pii-router" },
  },
  model4: {
    ...curatedModels.model4,
    source: { kind: "bundle", manifestUrl: "https://hub.test/pii-detector/detector.manifest.json", fileBase: "https://hub.test/pii-detector" },
  },
};

let scratchRoot: string | undefined;
const entities = new Map<string, Entity>();

function manifestJson(id: string, file: string, weights: string, passed: boolean): string {
  return JSON.stringify({
    id,
    tier: "2b",
    files: { text: [{ path: file, sha256: digestOf(weights) }] },
    evals: { textEval: { score: 0.9, passed } },
  });
}

async function rootDir(): Promise<string> {
  scratchRoot ??= await mkdtemp(join(tmpdir(), "local-inference-models-driver-"));
  return scratchRoot;
}

async function createEntity(key: string): Promise<Entity> {
  const dir = join(await rootDir(), key);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const downloads = new Map<CatalogId, Deferred.Deferred<FinishPlan>>();
  const holder: { loadGate: Deferred.Deferred<boolean> | undefined } = { loadGate: undefined };

  const http = HttpClient.make((request) => Effect.gen(function* () {
    if (request.url.startsWith("https://hub.test/e2b/")) {
      const gate = downloads.get("model1");
      if (gate === undefined) return HttpClientResponse.fromWeb(request, new Response("missing", { status: 404 }));
      const plan = yield* Deferred.await(gate);
      if (request.url.endsWith("eliza-1.manifest.json")) {
        return HttpClientResponse.fromWeb(request, new Response(manifestJson("eliza-1-2b", "text/weights.gguf", textWeights, plan.evalsPassed), { status: 200 }));
      }
      const body = plan.digestMatches ? textWeights : "tampered chat weights";
      return HttpClientResponse.fromWeb(request, new Response(body, { status: 200 }));
    }
    if (request.url.startsWith("https://hub.test/bge/")) {
      const gate = downloads.get("model2");
      if (gate === undefined) return HttpClientResponse.fromWeb(request, new Response("missing", { status: 404 }));
      const plan = yield* Deferred.await(gate);
      if (request.url.endsWith("bge.manifest.json")) {
        return HttpClientResponse.fromWeb(request, new Response(manifestJson("bge-small-en-v1.5", "bge-small-en-v1.5-f16.gguf", embeddingWeights, plan.evalsPassed), { status: 200 }));
      }
      const body = plan.digestMatches ? embeddingWeights : "tampered embedding weights";
      return HttpClientResponse.fromWeb(request, new Response(body, { status: 200 }));
    }
    if (request.url.startsWith("https://hub.test/pii-router/")) {
      const gate = downloads.get("model3");
      if (gate === undefined) return HttpClientResponse.fromWeb(request, new Response("missing", { status: 404 }));
      const plan = yield* Deferred.await(gate);
      if (request.url.endsWith("router.manifest.json")) {
        return HttpClientResponse.fromWeb(request, new Response(manifestJson("bert-tiny-pii-router", "bert-tiny-pii-router-q8_0.gguf", piiRouterWeights, plan.evalsPassed), { status: 200 }));
      }
      const body = plan.digestMatches ? piiRouterWeights : "tampered pii router weights";
      return HttpClientResponse.fromWeb(request, new Response(body, { status: 200 }));
    }
    if (request.url.startsWith("https://hub.test/pii-detector/")) {
      const gate = downloads.get("model4");
      if (gate === undefined) return HttpClientResponse.fromWeb(request, new Response("missing", { status: 404 }));
      const plan = yield* Deferred.await(gate);
      if (request.url.endsWith("detector.manifest.json")) {
        return HttpClientResponse.fromWeb(request, new Response(manifestJson("nym-pii-multilingual-small", "nym-pii-multilingual-small-q4_0-emb-q8_0-body.gguf", piiDetectorWeights, plan.evalsPassed), { status: 200 }));
      }
      const body = plan.digestMatches ? piiDetectorWeights : "tampered pii detector weights";
      return HttpClientResponse.fromWeb(request, new Response(body, { status: 200 }));
    }
    return HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }));
  }));

  const engine: InferenceEngine.Shape = {
    load: () => Effect.gen(function* () {
      const gate = holder.loadGate;
      if (gate === undefined) return;
      const loaded = yield* Deferred.await(gate);
      if (!loaded) return yield* Effect.fail(new EngineFailed({ capability: "text", reason: "driver load failed" }));
    }),
    unload: () => Effect.void,
    warmEmbedding: () => Effect.void,
    embed: () => Effect.succeed({ values: [1], space: { spaceModel: "BAAI/bge-small-en-v1.5", dimensions: 1, pooling: "ClsPooling" } }),
    warmPii: () => Effect.void,
    unloadPii: () => Effect.void,
    scanPii: () => Effect.succeed({ routed: true, spans: [] }),
    scanPiiBatch: (request) => Effect.succeed({ results: request.texts.map(() => ({ routed: true, spans: [] })) }),
    speechReady: () => Effect.succeed({ synthesis: true, transcription: true }),
    synthesize: () => Effect.succeed({ sampleRate: 16000, samples: new Float32Array(0) }),
    transcribe: () => Effect.succeed(""),
    scoreEndOfTurn: () => Effect.succeed({ available: true, complete: true, probability: 1 }),
  };

  const layer = Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.succeed(InferenceEngine, engine),
  );
  const models = await Effect.runPromise(Effect.provide(openLocalModels(dir, testCatalog), layer));
  return {
    dir,
    models,
    downloads,
    get loadGate() { return holder.loadGate; },
    set loadGate(value) { holder.loadGate = value; },
  };
}

async function entityOf(key: string): Promise<Entity> {
  const existing = entities.get(key);
  if (existing !== undefined) return existing;
  const made = await createEntity(key);
  entities.set(key, made);
  return made;
}

function installOf(state: LocalModels, id: CatalogId): string | undefined {
  return state.models[`$${id}`]?.install ?? state.models[id]?.install;
}

async function settleDownload(models: LocalModelsApi, id: CatalogId): Promise<void> {
  await Effect.runPromise(
    Stream.runHead(Stream.filter(models.changes, (state) => installOf(state, id) !== "Downloading")),
  );
  await Effect.runPromise(models.verifyAssignments().pipe(Effect.catch(() => Effect.succeed(true))));
}

async function settleLoading(models: LocalModelsApi): Promise<void> {
  await Effect.runPromise(
    Stream.runHead(Stream.filter(models.changes, (state) => state.activeStatus !== "ActiveLoading")),
  );
}

async function runAttempt<A, E>(work: Effect.Effect<A, E>): Promise<"accepted" | "refused"> {
  return Effect.runPromise(work.pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))));
}

async function dispatchEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = await entityOf(key);
  const { models, dir, downloads } = entity;
  const modelsDirectory = join(dir, "local-inference", "models");
  const assignmentsFile = join(dir, "local-inference", "assignments.json");

  switch (event.type) {
    case "startDownload": {
      if (!isCatalogId(event.modelId)) return "refused";
      const prev = downloads.get(event.modelId);
      const gate = Deferred.makeUnsafe<FinishPlan>();
      downloads.set(event.modelId, gate);
      const outcome = await runAttempt(models.download(event.modelId));
      if (outcome === "refused") {
        if (prev === undefined) downloads.delete(event.modelId);
        else downloads.set(event.modelId, prev);
      }
      return outcome;
    }
    case "cancelDownload": {
      if (!isCatalogId(event.modelId)) return "refused";
      const outcome = await runAttempt(models.cancelDownload(event.modelId));
      if (outcome === "accepted") downloads.delete(event.modelId);
      return outcome;
    }
    case "finishDownload": {
      if (!isCatalogId(event.modelId)) return "refused";
      const state = await Effect.runPromise(models.state());
      if (installOf(state, event.modelId) !== "Downloading") return "refused";
      const gate = downloads.get(event.modelId);
      if (gate === undefined) return "refused";
      await Effect.runPromise(Deferred.succeed(gate, { digestMatches: event.digestMatches, evalsPassed: event.evalsPassed }));
      await settleDownload(models, event.modelId);
      downloads.delete(event.modelId);
      return "accepted";
    }
    case "assignModel": {
      if (!isCatalogId(event.modelId)) return "refused";
      return runAttempt(models.assign(event.slot, event.modelId));
    }
    case "clearAssignment": {
      return runAttempt(models.assign(event.slot, undefined));
    }
    case "setAssignment": {
      if (event.modelId === "") return runAttempt(models.assign(event.slot, undefined));
      if (!isCatalogId(event.modelId)) return "refused";
      return runAttempt(models.assign(event.slot, event.modelId));
    }
    case "assignmentsUnreadable": {
      const before = await Effect.runPromise(models.state());
      if (!before.assignmentsReadable) return "refused";
      await writeFile(assignmentsFile, "{ not json");
      const readable = await Effect.runPromise(models.verifyAssignments().pipe(Effect.catch(() => Effect.succeed(true))));
      return readable ? "refused" : "accepted";
    }
    case "assignmentsRepaired": {
      const before = await Effect.runPromise(models.state());
      if (before.assignmentsReadable) return "refused";
      await rm(assignmentsFile, { force: true });
      return runAttempt(models.repairAssignments());
    }
    case "activateModel": {
      if (!isCatalogId(event.modelId)) return "refused";
      const prev = entity.loadGate;
      const gate = Deferred.makeUnsafe<boolean>();
      entity.loadGate = gate;
      const outcome = await runAttempt(models.activate(event.modelId));
      if (outcome === "refused") entity.loadGate = prev;
      return outcome;
    }
    case "finishLoading": {
      const state = await Effect.runPromise(models.state());
      if (state.activeStatus !== "ActiveLoading" || entity.loadGate === undefined) return "refused";
      const gate = entity.loadGate;
      await Effect.runPromise(Deferred.succeed(gate, event.loaded));
      await settleLoading(models);
      entity.loadGate = undefined;
      return "accepted";
    }
    case "deactivateModel": {
      const outcome = await runAttempt(models.deactivate());
      if (outcome === "accepted") entity.loadGate = undefined;
      return outcome;
    }
    case "uninstallModel": {
      if (!isCatalogId(event.modelId)) return "refused";
      return runAttempt(models.uninstall(event.modelId).pipe(Effect.tap((state) => Effect.sync(() => {
        if (state.activeStatus !== "ActiveLoading") entity.loadGate = undefined;
      }))));
    }
    case "modelUnreadable": {
      if (!isCatalogId(event.modelId)) return "refused";
      const before = await Effect.runPromise(models.state());
      if (installOf(before, event.modelId) !== "NotInstalled") return "refused";
      const entryPath = join(modelsDirectory, testCatalog[event.modelId].name);
      await rm(entryPath, { recursive: true, force: true });
      await writeFile(entryPath, "not a directory");
      const marked = await Effect.runPromise(models.probeUnreadable(event.modelId).pipe(Effect.catch(() => Effect.succeed(false))));
      return marked ? "accepted" : "refused";
    }
  }
}

export const driver: Driver<LocalModels> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const entity of entities.values()) {
      await Effect.runPromise(entity.models.close());
    }
    entities.clear();
  },
  dispatch: (key, event) => dispatchEvent(key, event),
  observe: async (key) => Effect.runPromise((await entityOf(key)).models.state()),
  async [Symbol.asyncDispose]() {
    for (const entity of entities.values()) {
      await Effect.runPromise(entity.models.close());
    }
    entities.clear();
    const root = scratchRoot;
    scratchRoot = undefined;
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  },
};

export const options: Options<LocalModels> = {
  keys: ["device-a"],
};
