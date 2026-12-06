// spec/files/localOcr.md, "Story: Read the selected image on device and stop the worker when I cancel"; spec/files/localOcr.md, "One exact worker reply advances the next local OCR action"
import { Effect, Fiber } from "effect";
import type { Driver, Options } from "../../gen/files__localOcr.conformance.ts";
import type { Event, OcrJob, OcrReply, OcrStep } from "../../gen/files__localOcr.ts";
import { recognizeLocalText, type OcrConfig } from "../../src/documents/local-ocr.vibe";

interface PostedMessage {
  readonly workerId: string;
  readonly jobId: string;
  readonly action: string;
  readonly payload: unknown;
}

class HarnessWorker {
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;
  workerId = "";
  lastMessage: PostedMessage | undefined;
  private onPosted: ((message: PostedMessage) => void) | undefined;

  constructor(_url: URL) {
    activeWorkerTarget?.(this);
  }

  postMessage(message: unknown): void {
    const parsed = message as PostedMessage;
    this.workerId = parsed.workerId;
    this.lastMessage = parsed;
    const notify = this.onPosted;
    this.onPosted = undefined;
    notify?.(parsed);
  }

  waitNextPost(): Promise<PostedMessage> {
    return new Promise<PostedMessage>((resolve) => {
      this.onPosted = resolve;
    });
  }

  deliver(data: unknown): void {
    this.onmessage?.({ data });
  }

  terminate(): void {
    this.terminated = true;
  }
}

class HarnessCanvas {
  readonly width: number;
  readonly height: number;
  private readonly buffer: Uint8ClampedArray;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.buffer = new Uint8ClampedArray(width * height * 4);
  }

  getContext() {
    const { buffer } = this;
    return {
      fillStyle: "",
      fillRect: () => undefined,
      drawImage: () => undefined,
      getImageData: () => ({ data: buffer }),
      putImageData: (image: { readonly data: Uint8ClampedArray }) => { buffer.set(image.data); },
    };
  }

  convertToBlob(opts?: { readonly type?: string }): Promise<Blob> {
    return Promise.resolve(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: opts?.type ?? "image/png" }));
  }
}

class HarnessImageData {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(data: Uint8ClampedArray, width: number, height: number) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
}

let activeWorkerTarget: ((worker: HarnessWorker) => void) | undefined;

const savedGlobals = {
  Worker: Object.getOwnPropertyDescriptor(globalThis, "Worker"),
  OffscreenCanvas: Object.getOwnPropertyDescriptor(globalThis, "OffscreenCanvas"),
  ImageData: Object.getOwnPropertyDescriptor(globalThis, "ImageData"),
  createImageBitmap: Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap"),
  location: Object.getOwnPropertyDescriptor(globalThis, "location"),
};

function installGlobals(): void {
  Object.defineProperty(globalThis, "Worker", { value: HarnessWorker, configurable: true, writable: true });
  Object.defineProperty(globalThis, "OffscreenCanvas", { value: HarnessCanvas, configurable: true, writable: true });
  Object.defineProperty(globalThis, "ImageData", { value: HarnessImageData, configurable: true, writable: true });
  Object.defineProperty(globalThis, "createImageBitmap", {
    value: () => Promise.resolve({ width: 32, height: 32, close: () => undefined }),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "location", { value: { href: "https://files.local/" }, configurable: true, writable: true });
}

function restoreGlobals(): void {
  for (const [name, desc] of Object.entries(savedGlobals)) {
    if (desc === undefined) Reflect.deleteProperty(globalThis, name);
    else Object.defineProperty(globalThis, name, desc);
  }
}

interface Entity {
  phase: OcrStep;
  jobNumber: number;
  workerClosed: boolean;
  exactResult: boolean;
  worker: HarnessWorker | undefined;
  fiber: Fiber.Fiber<{ readonly ok: boolean }> | undefined;
  done: Promise<{ readonly ok: boolean }>;
}

const config: OcrConfig = { workerUrl: "/ocr-worker.js", assetsUrl: "/ocr-assets/", language: "eng" };
const sampleImage = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: "image/png" });
const actionNames: Readonly<Partial<Record<OcrStep, string>>> = {
  LoadOcrEngine: "load",
  LoadOcrLanguage: "loadLanguage",
  InitializeOcr: "initialize",
  RecognizeOcr: "recognize",
};
const statusNames: Readonly<Record<OcrReply["kind"], string>> = {
  OcrProgressReply: "progress",
  OcrResolveReply: "resolve",
  OcrRejectReply: "reject",
  OtherOcrReply: "other",
};

const entities = new Map<string, Entity>();
const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work);

function freshEntity(): Entity {
  return {
    phase: "DecodeOcrImage",
    jobNumber: 0,
    workerClosed: false,
    exactResult: false,
    worker: undefined,
    fiber: undefined,
    done: Promise.resolve({ ok: false }),
  };
}

function entityOf(key: string): Entity {
  let found = entities.get(key);
  if (found === undefined) {
    found = freshEntity();
    entities.set(key, found);
  }
  return found;
}

async function drain(entity: Entity): Promise<void> {
  if (entity.fiber !== undefined) {
    await run(Fiber.interrupt(entity.fiber));
    entity.fiber = undefined;
  }
  await entity.done;
}

function waitingPhase(phase: OcrStep): boolean {
  return phase === "LoadOcrEngine" || phase === "LoadOcrLanguage" || phase === "InitializeOcr" || phase === "RecognizeOcr";
}

async function sendPrepare(entity: Entity, ready: boolean): Promise<"accepted" | "refused"> {
  if (entity.phase !== "DecodeOcrImage" || !ready) return "refused";
  let resolveCreated!: (worker: HarnessWorker) => void;
  const created = new Promise<HarnessWorker>((resolve) => { resolveCreated = resolve; });
  activeWorkerTarget = (worker) => {
    activeWorkerTarget = undefined;
    resolveCreated(worker);
  };
  let resolveDone!: (result: { readonly ok: boolean }) => void;
  entity.done = new Promise<{ readonly ok: boolean }>((resolve) => { resolveDone = resolve; });
  entity.fiber = Effect.runFork(
    recognizeLocalText(config, sampleImage).pipe(
      Effect.match({
        onSuccess: () => ({ ok: true }),
        onFailure: () => ({ ok: false }),
      }),
      Effect.tap((outcome) => Effect.sync(() => { resolveDone(outcome); })),
      Effect.onInterrupt(() => Effect.sync(() => { resolveDone({ ok: false }); })),
    ),
  );
  const worker = await created;
  entity.worker = worker;
  if (worker.lastMessage === undefined) await worker.waitNextPost();
  entity.phase = "LoadOcrEngine";
  entity.jobNumber = 1;
  return "accepted";
}

async function sendSettle(entity: Entity, reply: OcrReply): Promise<"accepted" | "refused"> {
  if (
    !waitingPhase(entity.phase) || entity.workerClosed || entity.worker === undefined ||
    !reply.sameWorker || reply.jobNumber !== entity.jobNumber || reply.actionName !== entity.phase ||
    (reply.kind !== "OcrResolveReply" && reply.kind !== "OcrRejectReply")
  ) {
    if (entity.worker !== undefined && !entity.workerClosed) {
      entity.worker.deliver({
        workerId: reply.sameWorker ? entity.worker.workerId : "foreign-worker",
        jobId: String(reply.jobNumber),
        action: actionNames[reply.actionName] ?? "ended",
        status: statusNames[reply.kind],
        data: reply.kind === "OcrProgressReply"
          ? { status: reply.hasProgressStatus ? "working" : 0, progress: reply.progressFinite ? 0.5 : Number.NaN }
          : undefined,
      });
    }
    return "refused";
  }
  const worker = entity.worker;
  const nextPost = reply.kind === "OcrResolveReply" && entity.phase !== "RecognizeOcr" ? worker.waitNextPost() : undefined;
  worker.deliver({
    workerId: worker.workerId,
    jobId: String(reply.jobNumber),
    action: actionNames[reply.actionName] ?? "ended",
    status: statusNames[reply.kind],
    data: reply.kind === "OcrResolveReply" && entity.phase === "RecognizeOcr" ? { text: "Recognized", confidence: 98 } : {},
  });
  if (reply.kind === "OcrRejectReply") {
    await entity.done;
    entity.phase = "EndedOcr";
    entity.workerClosed = true;
    return "accepted";
  }
  if (nextPost !== undefined) {
    const posted = await nextPost;
    entity.jobNumber = Number(posted.jobId);
    entity.phase = entity.jobNumber === 2 ? "LoadOcrLanguage" : entity.jobNumber === 3 ? "InitializeOcr" : "RecognizeOcr";
    return "accepted";
  }
  const outcome = await entity.done;
  if (!outcome.ok) throw new Error("recognizeLocalText did not resolve on exact RecognizeOcr reply");
  entity.phase = "RecognizedOcr";
  entity.exactResult = true;
  return "accepted";
}

async function sendEnd(entity: Entity): Promise<"accepted" | "refused"> {
  if (entity.workerClosed) return "refused";
  await drain(entity);
  entity.phase = "EndedOcr";
  entity.workerClosed = true;
  return "accepted";
}

async function send(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = entityOf(key);
  switch (event.type) {
    case "prepareOcrImage": return sendPrepare(entity, event.ready);
    case "settleOcrReply": return sendSettle(entity, event.reply);
    case "endOcrWorker": return sendEnd(entity);
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

installGlobals();

export const driver: Driver<OcrJob> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
  },
  dispatch: (key, event) => send(key, event),
  observe(key) {
    const entity = entityOf(key);
    return {
      phase: entity.phase,
      jobNumber: entity.jobNumber,
      workerClosed: entity.workerClosed,
      exactResult: entity.exactResult,
    };
  },
  async [Symbol.asyncDispose]() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
    restoreGlobals();
  },
};

export const options: Options<OcrJob> = {
  keys: ["a", "b"],
};
