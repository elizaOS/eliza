// spec/files/localOcr.md, "Story: Read the selected image on device and stop the worker when I cancel"; spec/files/localOcr.md, "One exact worker reply advances the next local OCR action"
import { Effect, type Fiber } from "effect";
import type { Driver, Options } from "../../gen/files__localOcr.conformance.ts";
import type { Event, OcrJob, OcrReply, OcrStep } from "../../gen/files__localOcr.ts";
import { recognizeLocalText, type OcrConfig } from "../../src/documents/local-ocr.vibe";
import {
  createEntityPool, defaultKeys, HarnessImageData, installGlobalOverrides, interruptFiber, makeHarnessCanvasClass,
} from "./_files-harness.ts";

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

const HarnessCanvas = makeHarnessCanvasClass({
  defaultMime: "image/png",
  defaultBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
});

let activeWorkerTarget: ((worker: HarnessWorker) => void) | undefined;

const restoreGlobals = installGlobalOverrides({
  Worker: HarnessWorker,
  OffscreenCanvas: HarnessCanvas,
  ImageData: HarnessImageData,
  createImageBitmap: () => Promise.resolve({ width: 32, height: 32, close: () => undefined }),
  location: { href: "https://files.local/" },
});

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

async function drain(entity: Entity): Promise<void> {
  const fiber = entity.fiber;
  entity.fiber = undefined;
  await interruptFiber(fiber, entity.done);
}

const pool = createEntityPool(freshEntity, drain, restoreGlobals);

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
  const entity = await pool.get(key);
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

export const driver: Driver<OcrJob> & { [Symbol.asyncDispose](): Promise<void> } = pool.asDriver(
  send,
  async (key) => {
    const entity = await pool.get(key);
    return {
      phase: entity.phase,
      jobNumber: entity.jobNumber,
      workerClosed: entity.workerClosed,
      exactResult: entity.exactResult,
    };
  },
);

export const options: Options<OcrJob> = { keys: [...defaultKeys] };
