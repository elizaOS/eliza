// spec/files/pdfInterpretation.md, "Story: Interpret the complete attachment only while it is still authorized"; spec/files/pdfInterpretation.md, "Partial or stale page work cannot produce a mapped value"
import { Effect, Fiber } from "effect";
import type { Driver, Options } from "../../gen/files__pdfInterpretation.conformance.ts";
import type { DocumentEnvelope, Event, PageText, PdfFailure, PdfFailureKind, PdfInput, PdfPhase, PdfRun, ScopeCheck } from "../../gen/files__pdfInterpretation.ts";
import { interpretPdf, type PdfInterpretationFailed, type PdfPorts } from "../../src/documents/pdf-interpretation.vibe";

type Gate =
  | { readonly kind: "idle" }
  | { readonly kind: "awaitPage"; readonly release: (action: "continue" | "fail-lifecycle" | "fail-page") => void }
  | { readonly kind: "awaitVision"; readonly release: (action: "continue" | "fail-lifecycle" | "fail-ocr") => void }
  | { readonly kind: "awaitDescribe"; readonly release: (action: { readonly kind: "text"; readonly value: string } | { readonly kind: "fail-lifecycle" } | { readonly kind: "fail-vision" }) => void }
  | { readonly kind: "awaitStart"; readonly release: (action: "continue" | "fail-lifecycle" | "fail-map") => void }
  | { readonly kind: "awaitReturn"; readonly release: (action: { readonly kind: "return"; readonly ref: number } | { readonly kind: "fail-lifecycle" } | { readonly kind: "fail-map" }) => void };

interface Entity {
  phase: PdfPhase;
  pageCount: number;
  completed: number;
  documentRef: number;
  mappedRef: number;
  failure: PdfFailureKind;
  scope: ScopeCheck;
  lifecycleFails: boolean;
  pageFails: boolean;
  mapFails: boolean;
  gate: Gate;
  awaitingGate: (() => void) | undefined;
  fiber: Fiber.Fiber<number, PdfInterpretationFailed> | undefined;
  done: Promise<void>;
  cancelling: boolean;
  stage: "opening" | "beforePage" | "rendering" | "requestingVision" | "keeping" | "beforeStart" | "starting" | "returning";
}

const validScope: ScopeCheck = { ownerCurrent: true, notAborted: true, outboundAllowed: true, exactAuthority: true, ambientAttribution: false };
const pngDataUrl = "data:image/png;base64,iVBORw0KGgo=";
const pdfBytes = new TextEncoder().encode("%PDF-1.7\n");
const badBytes = new TextEncoder().encode("NOT-PDF\n");
const entities = new Map<string, Entity>();

const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work);

function scopeOk(scope: ScopeCheck): boolean {
  return scope.ownerCurrent && scope.notAborted && scope.outboundAllowed && scope.exactAuthority && !scope.ambientAttribution;
}

function pdfInputOk(input: PdfInput): boolean {
  return input.exactMime && input.bytes && input.nonempty && input.headerInFirst1024 && input.lifecyclePort;
}

function pageTextOk(text: PageText): boolean {
  if (!text.visionNonempty) return false;
  if (text.visionBlank) return !(text.nativeNonempty || text.ocrNonempty) && (text.noOperators || text.ocrRan);
  return true;
}

function envelopeOk(envelope: DocumentEnvelope): boolean {
  if (!envelope.completeFlag || !envelope.pagesArray || envelope.pageCount <= 0 || !Number.isSafeInteger(envelope.pageCount)) return false;
  if (envelope.pages.length !== envelope.pageCount) return false;
  return envelope.pages.every((page, idx) => page.number === idx + 1 && page.nativeString && page.visionNonblankString && page.method !== "InvalidPage");
}

function failureFromReason(reason: PdfInterpretationFailed["reason"]): PdfFailureKind {
  if (reason === "aborted") return "FailureAborted";
  if (reason === "owner-lost") return "FailureOwnerLost";
  if (reason === "transcription-unavailable") return "FailureTranscriptionUnavailable";
  return "FailurePageFailed";
}

function freshEntity(): Entity {
  return {
    phase: "PdfNew",
    pageCount: 0,
    completed: 0,
    documentRef: 0,
    mappedRef: 0,
    failure: "NoFailure",
    scope: validScope,
    lifecycleFails: false,
    pageFails: false,
    mapFails: false,
    gate: { kind: "idle" },
    awaitingGate: undefined,
    fiber: undefined,
    done: Promise.resolve(),
    cancelling: false,
    stage: "opening",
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

function pauseFor<A>(entity: Entity, makeGate: (resolve: (value: A) => void) => Gate): Effect.Effect<A> {
  return Effect.promise(() => new Promise<A>((resolve) => {
    entity.gate = makeGate(resolve);
    const notify = entity.awaitingGate;
    entity.awaitingGate = undefined;
    notify?.();
  }));
}

async function waitForPauseOrFinish(entity: Entity): Promise<"paused" | "finished"> {
  if (entity.gate.kind !== "idle") return "paused";
  const paused = new Promise<"paused">((resolve) => {
    entity.awaitingGate = () => resolve("paused");
  });
  const outcome = await Promise.race([paused, entity.done.then(() => "finished" as const)]);
  entity.awaitingGate = undefined;
  return outcome;
}

async function drain(entity: Entity): Promise<void> {
  entity.cancelling = true;
  const current = entity.gate;
  entity.gate = { kind: "idle" };
  switch (current.kind) {
    case "idle":
      break;
    case "awaitPage":
      current.release("fail-page");
      break;
    case "awaitVision":
      current.release("fail-ocr");
      break;
    case "awaitDescribe":
      current.release({ kind: "fail-vision" });
      break;
    case "awaitStart":
      current.release("fail-map");
      break;
    case "awaitReturn":
      current.release({ kind: "fail-map" });
      break;
  }
  if (entity.fiber !== undefined) {
    await run(Fiber.interrupt(entity.fiber));
    entity.fiber = undefined;
  }
  await entity.done;
}

function makePorts(entity: Entity, pageCount: number, openFails = false): PdfPorts {
  return {
    scope: () => entity.scope,
    lifecycle: () => Effect.suspend(() => {
      if (entity.cancelling || entity.lifecycleFails) return Effect.fail("lifecycle-lost");
      if (entity.stage === "beforePage") {
        return Effect.flatMap(
          pauseFor<"continue" | "fail-lifecycle" | "fail-page">(entity, (release) => ({ kind: "awaitPage", release })),
          (action) => {
            if (action === "fail-lifecycle") return Effect.fail("lifecycle-lost");
            if (action === "fail-page") entity.pageFails = true;
            entity.stage = "rendering";
            return Effect.void;
          },
        );
      }
      if (entity.stage === "beforeStart") {
        return Effect.flatMap(
          pauseFor<"continue" | "fail-lifecycle" | "fail-map">(entity, (release) => ({ kind: "awaitStart", release })),
          (action) => {
            if (action === "fail-lifecycle") return Effect.fail("lifecycle-lost");
            if (action === "fail-map") entity.mapFails = true;
            entity.stage = "starting";
            return Effect.void;
          },
        );
      }
      return Effect.void;
    }),
    open: () => Effect.suspend(() => {
      if (openFails) return Effect.fail("open-failed");
      return Effect.succeed({
        pageCount,
        page: () => Effect.suspend(() => {
          if (entity.pageFails) return Effect.fail("page-failed");
          return Effect.succeed({
            width: 612,
            height: 792,
            nativeText: "",
            nativePositionedText: [],
            operatorCount: 0,
            hasVisualContent: false,
            render: () => Effect.succeed(pngDataUrl),
          });
        }),
      });
    }),
    ocr: () => Effect.suspend(() => {
      entity.stage = "requestingVision";
      return Effect.flatMap(
        pauseFor<"continue" | "fail-lifecycle" | "fail-ocr">(entity, (release) => ({ kind: "awaitVision", release })),
        (action) => {
          if (action === "fail-ocr") return Effect.fail("ocr-failed");
          if (action === "fail-lifecycle") entity.lifecycleFails = true;
          return Effect.succeed("");
        },
      );
    }),
    describe: () => Effect.suspend(() => {
      entity.stage = "keeping";
      return Effect.flatMap(
        pauseFor<{ readonly kind: "text"; readonly value: string } | { readonly kind: "fail-lifecycle" } | { readonly kind: "fail-vision" }>(
          entity,
          (release) => ({ kind: "awaitDescribe", release }),
        ),
        (action) => {
          if (action.kind === "fail-vision") return Effect.fail("vision-failed");
          if (action.kind === "fail-lifecycle") {
            entity.lifecycleFails = true;
            return Effect.succeed("text");
          }
          return Effect.succeed(action.value);
        },
      );
    }),
  };
}

function launch(entity: Entity, mimeType: string, bytes: Uint8Array, pageCount: number, documentRef: number, openFails = false): void {
  const ports = makePorts(entity, pageCount, openFails);
  const mapper = () => Effect.suspend(() => {
    if (entity.mapFails) return Effect.fail("map-failed");
    entity.stage = "returning";
    return Effect.flatMap(
      pauseFor<{ readonly kind: "return"; readonly ref: number } | { readonly kind: "fail-lifecycle" } | { readonly kind: "fail-map" }>(
        entity,
        (release) => ({ kind: "awaitReturn", release }),
      ),
      (action) => {
        if (action.kind === "fail-map") return Effect.fail("map-failed");
        if (action.kind === "fail-lifecycle") {
          entity.lifecycleFails = true;
          return Effect.succeed(1);
        }
        return Effect.succeed(action.ref);
      },
    );
  });
  let finish!: () => void;
  entity.done = new Promise<void>((resolve) => { finish = resolve; });
  let lifecycleCount = 0;
  const wrappedPorts: PdfPorts = {
    ...ports,
    lifecycle: () => Effect.suspend(() => {
      lifecycleCount += 1;
      if (entity.stage === "opening" && lifecycleCount === 3) entity.stage = "beforePage";
      else if (entity.stage === "keeping") {
        entity.stage = entity.completed + 1 < entity.pageCount ? "beforePage" : "beforeStart";
        return Effect.void;
      }
      return ports.lifecycle();
    }),
  };
  const program = interpretPdf(mimeType, bytes, wrappedPorts, documentRef, mapper).pipe(
    Effect.tap((mapped) => Effect.sync(() => {
      entity.phase = "PdfReturned";
      entity.mappedRef = mapped;
    })),
    Effect.tapError((error) => Effect.sync(() => {
      if (!entity.cancelling && entity.phase !== "PdfNew") {
        entity.phase = "PdfFailed";
        entity.pageCount = 0;
        entity.completed = 0;
        entity.documentRef = 0;
        entity.mappedRef = 0;
        entity.failure = failureFromReason(error.reason);
      }
    })),
    Effect.ensuring(Effect.sync(() => { finish(); })),
  );
  entity.fiber = Effect.runFork(program);
}

async function sendOpenPdf(entity: Entity, event: Extract<Event, { type: "openPdf" }>): Promise<"accepted" | "refused"> {
  if (entity.phase !== "PdfNew" || !pdfInputOk(event.pdfInput) || event.pageCount <= 0 || !Number.isSafeInteger(event.pageCount) || event.documentRef <= 0 || !scopeOk(event.scope)) {
    return "refused";
  }
  entity.scope = event.scope;
  entity.pageCount = event.pageCount;
  entity.documentRef = event.documentRef;
  entity.stage = "opening";
  const mime = event.pdfInput.exactMime ? "application/pdf" : "text/plain";
  const bytes = !event.pdfInput.nonempty ? new Uint8Array(0) : event.pdfInput.headerInFirst1024 ? pdfBytes : badBytes;
  launch(entity, mime, bytes, event.pageCount, event.documentRef);
  const outcome = await waitForPauseOrFinish(entity);
  if (outcome !== "paused") {
    entity.pageCount = 0;
    entity.documentRef = 0;
    return "refused";
  }
  entity.phase = "PdfPage";
  return "accepted";
}

async function sendRenderPdfPage(entity: Entity, event: Extract<Event, { type: "renderPdfPage" }>): Promise<"accepted" | "refused"> {
  if (entity.phase !== "PdfPage" || entity.gate.kind !== "awaitPage" || entity.completed >= entity.pageCount || event.pageNumber !== entity.completed + 1 || !event.imageDecoded || !scopeOk(event.scope)) {
    return "refused";
  }
  entity.scope = event.scope;
  const release = entity.gate.release;
  entity.gate = { kind: "idle" };
  release("continue");
  const outcome = await waitForPauseOrFinish(entity);
  if (outcome !== "paused") throw new Error("interpretPdf did not pause at PdfRendered");
  entity.phase = "PdfRendered";
  return "accepted";
}

async function sendRequestVision(entity: Entity, event: Extract<Event, { type: "requestVision" }>): Promise<"accepted" | "refused"> {
  if (entity.phase !== "PdfRendered" || entity.gate.kind !== "awaitVision" || !scopeOk(event.scope)) return "refused";
  entity.scope = event.scope;
  const release = entity.gate.release;
  entity.gate = { kind: "idle" };
  release("continue");
  const outcome = await waitForPauseOrFinish(entity);
  if (outcome !== "paused") throw new Error("interpretPdf did not pause at PdfVision");
  entity.phase = "PdfVision";
  return "accepted";
}

async function sendKeepPdfPage(entity: Entity, event: Extract<Event, { type: "keepPdfPage" }>): Promise<"accepted" | "refused"> {
  if (entity.phase !== "PdfVision" || entity.gate.kind !== "awaitDescribe" || entity.completed >= entity.pageCount || event.pageNumber !== entity.completed + 1 || !pageTextOk(event.pageText) || !scopeOk(event.scope)) {
    return "refused";
  }
  entity.scope = event.scope;
  const release = entity.gate.release;
  entity.gate = { kind: "idle" };
  release({ kind: "text", value: event.pageText.visionBlank ? "[BLANK PAGE]" : "Recognized text" });
  const outcome = await waitForPauseOrFinish(entity);
  if (outcome !== "paused") throw new Error("interpretPdf did not pause after keepPdfPage");
  entity.completed += 1;
  entity.phase = "PdfPage";
  return "accepted";
}

async function sendStartInterpretation(entity: Entity, event: Extract<Event, { type: "startInterpretation" }>): Promise<"accepted" | "refused"> {
  if (entity.phase !== "PdfPage" || entity.gate.kind !== "awaitStart" || entity.completed !== entity.pageCount || event.checkedDocumentRef !== entity.documentRef || event.envelope.pageCount !== entity.pageCount || !envelopeOk(event.envelope) || !scopeOk(event.scope)) {
    return "refused";
  }
  entity.scope = event.scope;
  const release = entity.gate.release;
  entity.gate = { kind: "idle" };
  release("continue");
  const outcome = await waitForPauseOrFinish(entity);
  if (outcome !== "paused") throw new Error("interpretPdf did not pause at PdfMapping");
  entity.phase = "PdfMapping";
  return "accepted";
}

async function sendReturnInterpretation(entity: Entity, event: Extract<Event, { type: "returnInterpretation" }>): Promise<"accepted" | "refused"> {
  if (entity.phase !== "PdfMapping" || entity.gate.kind !== "awaitReturn" || event.mappedRef <= 0 || !scopeOk(event.scope)) return "refused";
  entity.scope = event.scope;
  const release = entity.gate.release;
  entity.gate = { kind: "idle" };
  release({ kind: "return", ref: event.mappedRef });
  await entity.done;
  return "accepted";
}

async function sendFailPdf(entity: Entity, failureInput: PdfFailure): Promise<"accepted" | "refused"> {
  if (entity.phase === "PdfReturned" || entity.phase === "PdfFailed") return "refused";
  entity.scope = { ...validScope, notAborted: !failureInput.aborted };
  if (entity.phase === "PdfNew") {
    entity.phase = "PdfPage";
    entity.lifecycleFails = failureInput.lifecycleRejected;
    entity.stage = "opening";
    launch(entity, "application/pdf", pdfBytes, 1, 1, !failureInput.aborted && !failureInput.lifecycleRejected);
    await entity.done;
    return "accepted";
  }
  const current = entity.gate;
  entity.gate = { kind: "idle" };
  switch (current.kind) {
    case "idle":
      return "refused";
    case "awaitPage":
      current.release(failureInput.lifecycleRejected ? "fail-lifecycle" : failureInput.aborted ? "continue" : "fail-page");
      break;
    case "awaitVision":
      current.release(failureInput.lifecycleRejected ? "fail-lifecycle" : "fail-ocr");
      break;
    case "awaitDescribe":
      current.release(failureInput.lifecycleRejected ? { kind: "fail-lifecycle" } : failureInput.visionRejected ? { kind: "fail-vision" } : { kind: "text", value: "" });
      break;
    case "awaitStart":
      current.release(failureInput.lifecycleRejected ? "fail-lifecycle" : failureInput.aborted ? "continue" : "fail-map");
      break;
    case "awaitReturn":
      current.release(failureInput.lifecycleRejected ? { kind: "fail-lifecycle" } : { kind: "fail-map" });
      break;
  }
  await entity.done;
  return "accepted";
}

async function send(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = entityOf(key);
  switch (event.type) {
    case "openPdf": return sendOpenPdf(entity, event);
    case "renderPdfPage": return sendRenderPdfPage(entity, event);
    case "requestVision": return sendRequestVision(entity, event);
    case "keepPdfPage": return sendKeepPdfPage(entity, event);
    case "startInterpretation": return sendStartInterpretation(entity, event);
    case "returnInterpretation": return sendReturnInterpretation(entity, event);
    case "failPdf": return sendFailPdf(entity, event.failureInput);
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

export const driver: Driver<PdfRun> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
  },
  dispatch: (key, event) => send(key, event),
  observe(key) {
    const entity = entityOf(key);
    return {
      phase: entity.phase,
      pageCount: entity.pageCount,
      completed: entity.completed,
      documentRef: entity.documentRef,
      mappedRef: entity.mappedRef,
      failure: entity.failure,
    };
  },
  async [Symbol.asyncDispose]() {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
  },
};

export const options: Options<PdfRun> = {
  keys: ["a", "b"],
};
