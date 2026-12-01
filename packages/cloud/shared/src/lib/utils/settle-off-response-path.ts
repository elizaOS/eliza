import { bindCloudBindings } from "../runtime/cloud-bindings";

type WorkerLifetime = { waitUntil(task: Promise<unknown>): void };

const inferenceBodies = new WeakMap<WorkerLifetime, { done: Promise<void>; pending: boolean }>();

/** Registers background work without starting its I/O while the inference response is open. */
export function inferenceBodyOpen(lifetime: WorkerLifetime | undefined): boolean {
  return lifetime !== undefined && inferenceBodies.has(lifetime);
}

export function afterInferenceBody(lifetime: WorkerLifetime, work: () => Promise<unknown>): void {
  const body = inferenceBodies.get(lifetime);
  if (body) body.pending = true;
  lifetime.waitUntil((body?.done ?? Promise.resolve()).then(bindCloudBindings(work)));
}

/** The last upstream byte, an upstream failure or a cancelled request releases background work. */
export async function withInferenceBody(
  lifetime: WorkerLifetime,
  signal: AbortSignal,
  serve: () => Promise<Response>,
): Promise<Response> {
  if (inferenceBodies.has(lifetime)) return serve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const body = { done: promise, pending: false };
  inferenceBodies.set(lifetime, body);
  const release = () => {
    if (inferenceBodies.get(lifetime) === body) inferenceBodies.delete(lifetime);
    signal.removeEventListener("abort", release);
    resolve();
  };
  try {
    const response = await serve();
    if (!body.pending || !response.body || response.status === 101 || signal.aborted) {
      release();
      return response;
    }
    signal.addEventListener("abort", release, { once: true });
    const reader = response.body.getReader();
    const delivery = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const result = await reader.read();
            if (result.done) {
              controller.close();
              release();
            } else {
              controller.enqueue(result.value);
            }
          } catch (error) {
            controller.error(error);
            release();
          }
        },
        cancel(reason) {
          release();
          return reader.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(delivery, response);
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * Run a post-response billing/settlement task OFF the response hot path (#8759).
 *
 * On a Cloudflare Worker, `executionCtx.waitUntil` keeps the request alive for
 * the writes (billUsage → settleReservation → reconcile → analytics → audit)
 * WITHOUT blocking the bytes returned to the client — that ~7-11s/turn chain was
 * previously awaited inline on the response path. Without an `executionCtx`
 * (tests, non-Worker callers) the task runs inline so behavior is identical.
 *
 * The caller owns error handling INSIDE `task` (e.g. settleReservation(0) on a
 * billUsage failure); this helper only decides defer-vs-inline.
 */
export function settleOffResponsePath(
  executionCtx: { waitUntil(promise: Promise<unknown>): void } | undefined,
  task: () => Promise<void>,
): Promise<void> {
  if (typeof executionCtx?.waitUntil === "function") {
    afterInferenceBody(executionCtx, task);
    return Promise.resolve();
  }
  return task();
}
