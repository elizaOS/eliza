// spec/files/scan/correction.md, "Story: Preview a perspective correction and decide whether to replace my page"; spec/files/scan/correction.md, "A preview belongs to its current corners and active review"; spec/files/scan/correction.md, "Only adoption can replace the selected page and discard its text"
import { Effect, type Fiber } from "effect";
import type { Driver, Options } from "../../gen/files__scan__correction.conformance.ts";
import type { Correction, Event } from "../../gen/files__scan__correction.ts";
import { correctionSession, type CorrectionParent, type ScanCorners } from "../../src/documents/scan-correction.vibe";
import {
  createEntityPool, defaultKeys, HarnessImageData, installGlobalOverrides, interruptFiber, makeHarnessCanvasClass, run,
} from "./_files-harness.ts";

type Session = Effect.Success<ReturnType<typeof correctionSession>>;

interface HarnessBitmap {
  readonly width: number;
  readonly height: number;
  readonly pattern: "quad" | "blank";
  close(): void;
}

const HarnessCanvas = makeHarnessCanvasClass<HarnessBitmap>({
  fillRect: (buffer) => { buffer.fill(255); },
  drawImage: (buffer, w, h, bitmap) => {
    if (bitmap.pattern !== "quad") return;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const inside = x >= Math.floor(w * 0.2) && x < Math.floor(w * 0.8) && y >= Math.floor(h * 0.2) && y < Math.floor(h * 0.8);
        const val = inside ? 255 : 0;
        const at = (y * w + x) * 4;
        buffer[at] = val;
        buffer[at + 1] = val;
        buffer[at + 2] = val;
        buffer[at + 3] = 255;
      }
    }
  },
  defaultMime: "image/jpeg",
  defaultBytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
});

interface PendingDecode {
  readonly resolve: (bitmap: HarnessBitmap) => void;
  readonly reject: (error: Error) => void;
}

let activeDecodeHandler: ((pending: PendingDecode) => void) | undefined;

const restoreGlobals = installGlobalOverrides({
  OffscreenCanvas: HarnessCanvas,
  ImageData: HarnessImageData,
  createImageBitmap: () => new Promise<HarnessBitmap>((resolve, reject) => {
    if (activeDecodeHandler !== undefined) {
      const handler = activeDecodeHandler;
      activeDecodeHandler = undefined;
      handler({ resolve, reject });
      return;
    }
    resolve({ width: 64, height: 64, pattern: "blank", close: () => undefined });
  }),
});

interface Entity {
  readonly session: Session;
  parentCurrent: boolean;
  completeBytes: number;
  pending: PendingDecode | undefined;
  fiber: Fiber.Fiber<unknown, unknown> | undefined;
  done: Promise<void>;
}

const samplePage = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" });
const shiftedCorners: ScanCorners = [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.1 }, { x: 0.9, y: 0.9 }, { x: 0.1, y: 0.9 }];

async function createEntity(): Promise<Entity> {
  const holder: { entity?: Entity } = {};
  const parent: CorrectionParent = {
    current: () => holder.entity!.parentCurrent,
    replace: () => Effect.sync(() => holder.entity!.parentCurrent),
    documentBytesWith: () => holder.entity!.completeBytes,
  };
  const session = await run(correctionSession(parent));
  const entity: Entity = {
    session,
    parentCurrent: true,
    completeBytes: 10,
    pending: undefined,
    fiber: undefined,
    done: Promise.resolve(),
  };
  holder.entity = entity;
  return entity;
}

async function drain(entity: Entity): Promise<void> {
  const pending = entity.pending;
  entity.pending = undefined;
  pending?.reject(new Error("cancelled"));
  const fiber = entity.fiber;
  entity.fiber = undefined;
  await interruptFiber(fiber, entity.done);
}

const pool = createEntityPool(createEntity, drain, restoreGlobals);

async function startAsync(entity: Entity, work: Effect.Effect<unknown, unknown>): Promise<"accepted" | "refused"> {
  let resolvePaused!: (pending: PendingDecode) => void;
  const paused = new Promise<PendingDecode>((resolve) => { resolvePaused = resolve; });
  activeDecodeHandler = resolvePaused;
  let resolveDone!: () => void;
  entity.done = new Promise<void>((resolve) => { resolveDone = resolve; });
  entity.fiber = Effect.runFork(
    work.pipe(
      Effect.catch(() => Effect.void),
      Effect.ensuring(Effect.sync(() => { resolveDone(); })),
    ),
  );
  const outcome = await Promise.race([
    paused.then((pending) => ({ kind: "paused" as const, pending })),
    entity.done.then(() => ({ kind: "done" as const })),
  ]);
  activeDecodeHandler = undefined;
  if (outcome.kind !== "paused") return "refused";
  entity.pending = outcome.pending;
  return "accepted";
}

async function send(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = await pool.get(key);
  const current = await run(entity.session.state());
  switch (event.type) {
    case "loadPage":
      return await run(entity.session.load(samplePage, event.hasText).pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))));
    case "openCorrection":
      return await run(entity.session.open().pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))));
    case "changeCorners":
      return await run(entity.session.move(shiftedCorners).pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))));
    case "detectCorners": {
      if (current.phase !== "Editing" && current.phase !== "PreviewReady") return "refused";
      return await startAsync(entity, entity.session.detect());
    }
    case "settleDetection": {
      if (current.phase !== "Detecting" || event.ownerId !== current.generation || entity.pending === undefined) return "refused";
      const pending = entity.pending;
      entity.pending = undefined;
      pending.resolve({ width: 64, height: 64, pattern: event.found ? "quad" : "blank", close: () => undefined });
      await entity.done;
      return "accepted";
    }
    case "generatePreview": {
      if (current.phase !== "Editing" && current.phase !== "PreviewReady") return "refused";
      return await startAsync(entity, entity.session.generate());
    }
    case "settlePreview": {
      if (current.phase !== "Generating" || event.ownerId !== current.generation || entity.pending === undefined) return "refused";
      const pending = entity.pending;
      entity.pending = undefined;
      if (event.produced) pending.resolve({ width: 64, height: 64, pattern: "blank", close: () => undefined });
      else pending.reject(new Error("decode-failed"));
      await entity.done;
      return "accepted";
    }
    case "adoptCorrection": {
      if (current.phase !== "PreviewReady" || !current.previewUrl || current.previewCorners !== current.corners) return "refused";
      entity.parentCurrent = event.parentCurrent && event.pageAdmitted;
      entity.completeBytes = event.completeBytes;
      return await run(entity.session.adopt().pipe(Effect.as("accepted" as const), Effect.catch(() => Effect.succeed("refused" as const))));
    }
    case "cancelCorrection": {
      if (current.phase === "Closed") return "refused";
      await run(entity.session.cancel());
      await drain(entity);
      return "accepted";
    }
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

export const driver: Driver<Correction> & { [Symbol.asyncDispose](): Promise<void> } = pool.asDriver(
  send,
  async (key) => await run((await pool.get(key)).session.state()),
);

export const options: Options<Correction> = { keys: [...defaultKeys] };
