import {
  planModel,
  type ComparisonShape,
  type ModelPath,
  type ModelPlan,
  type ModelStep,
  type Oracle,
  type PathStrategy,
  type PlanOptions,
  type Sent,
  type TransitionCoverage,
} from "../conformance.ts";

export {
  planModel,
  type ModelPath,
  type ModelPlan,
  type ModelStep,
  type PathStrategy,
  type PlanOptions,
  type TransitionCoverage,
};

export type ModelState<O> = O extends { readonly initial: infer S } ? S : never;
export type ModelEvent<O> = O extends { parseEvent(raw: unknown): infer E } ? Extract<Exclude<E, undefined>, { readonly type: string }> : never;
export type ModelSender<O> = O extends { parseSender(raw: unknown): infer B } ? Exclude<B, undefined> : undefined;
export type ModelInput<E, By> = [By] extends [undefined] ? E : E & { readonly by: By };

export interface ModelStepMeta<S, By> {
  readonly path: string;
  readonly index: number;
  readonly before: S;
  readonly after: S;
  readonly allowed: boolean;
  readonly by: By;
  readonly out?: unknown;
}

export interface ModelStateMeta<S, E, By> {
  readonly path: string;
  readonly index: number;
  readonly targetState: string;
  readonly step?: ModelStep<S, E>;
  readonly by?: By;
}

export type EventHandlers<S, E extends { readonly type: string }, By, Ctx> = {
  readonly [K in E["type"]]: (
    event: Extract<E, { readonly type: K }>,
    ctx: Ctx,
    meta: ModelStepMeta<S, By>,
  ) => void | Promise<void>;
};

export interface ModelAdapter<S, E extends { readonly type: string }, By, Ctx> {
  readonly setup: () => Ctx | Promise<Ctx>;
  readonly teardown?: (ctx: Ctx) => void | Promise<void>;
  readonly events: EventHandlers<S, E, By, Ctx>;
  readonly assertState: (state: S, ctx: Ctx, meta: ModelStateMeta<S, E, By>) => void | Promise<void>;
  readonly assertRefusal?: (
    event: ModelInput<E, By>,
    state: S,
    ctx: Ctx,
    meta: ModelStepMeta<S, By>,
  ) => void | Promise<void>;
}

export interface RunModelOptions<S, E, By> extends PlanOptions<S, E> {
  readonly events: readonly ModelInput<E, By>[];
  readonly shape?: ComparisonShape;
  readonly assertCoverage?: boolean;
}

export interface ModelRunReport<S, E> {
  readonly strategy: PathStrategy;
  readonly paths: number;
  readonly steps: number;
  readonly coverage: ModelPlan<S, E>["coverage"];
}

// eslint-disable-next-line no-control-regex
export function mbtText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function mbtName(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim().toLowerCase()
}

// Shape normalisation only: keys are field names here, and a normalised
// key collision is an error rather than a silent overwrite.
export function mbtValue(value: unknown): unknown {
  if (typeof value === "string") return mbtText(value)
  if (Array.isArray(value)) return value.map((item) => mbtValue(item))
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    const plain: Record<string, unknown> = Object.create(null)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const normalized = mbtText(key)
      if (Object.hasOwn(plain, normalized)) throw new Error(`model shape key collision after spelling normalisation: ${normalized}`)
      plain[normalized] = mbtValue(item)
    }
    return plain
  }
  return value
}

export function mbtShape(shape: ComparisonShape | undefined): ComparisonShape {
  return (typeof shape === "string" ? mbtName(shape) : mbtValue(shape ?? "scalar")) as ComparisonShape
}

export function mbtEvent<T extends Record<string, unknown>>(event: T): T {
  // Only the spelling-bearing fields are normalised; payload strings and
  // payload keys reach the oracle and handlers exactly as supplied.
  const plain: Record<string, unknown> = { ...event }
  if (typeof plain.type === "string") plain.type = mbtText(plain.type)
  // Sender identity (by) stays exact: a decorated sender is not the owner.
  return plain as T
}

function wrapModelError(where: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`Model test failed at ${where}: ${detail}`, { cause: error });
}

export async function runModel<O extends Oracle<any, any>, Ctx>(
  oracle: O,
  adapter: ModelAdapter<ModelState<O>, ModelEvent<O>, ModelSender<O>, Ctx>,
  options: RunModelOptions<ModelState<O>, ModelEvent<O>, ModelSender<O>>,
): Promise<ModelRunReport<ModelState<O>, ModelEvent<O>>> {
  type S = ModelState<O>;
  type E = ModelEvent<O>;
  type By = ModelSender<O>;
  if (!options.events.length) {
    throw new Error("Model test requires at least one event");
  }
  const transitionNames = [...new Set(Object.keys(adapter.events).map((name) => mbtText(name)))].sort();
  const plan = planModel<S, E>(oracle as Oracle<S, E>, options.events.map((event) => mbtEvent(event as Record<string, unknown>)) as readonly Sent<E>[], mbtShape(options.shape), {
    ...options,
    ...(options.strategy ? { strategy: mbtName(options.strategy) as typeof options.strategy } : {}),
    transitions: options.transitions ? [...new Set(options.transitions.map((name) => mbtText(name)))] : transitionNames,
  });

  if (options.assertCoverage && plan.coverage.transitions.uncovered.length > 0) {
    throw new Error(
      `Model test uncovered transitions (${plan.coverage.transitions.accepted.length}/${plan.coverage.transitions.total}): ${plan.coverage.transitions.uncovered.join(", ")}`,
    );
  }

  const runWithContext = async (body: (ctx: Ctx) => Promise<void>) => {
    const ctx = await adapter.setup();
    let primaryError: unknown;
    let failed = false;
    try {
      await body(ctx);
    } catch (error) {
      failed = true;
      primaryError = error;
    }
    try {
      await adapter.teardown?.(ctx);
    } catch (teardownError) {
      if (!failed) throw teardownError;
      const primaryMsg = primaryError instanceof Error ? primaryError.message : String(primaryError);
      const teardownMsg = teardownError instanceof Error ? teardownError.message : String(teardownError);
      throw new Error(`${primaryMsg} (teardown also failed: ${teardownMsg})`, { cause: teardownError });
    }
    if (failed) throw primaryError;
  };

  let totalSteps = 0;
  if (!plan.paths.length) {
    await runWithContext(async (ctx) => {
      try {
        await adapter.assertState(oracle.initial, ctx, { path: "initial", index: 0, targetState: "initial" });
      } catch (error) {
        throw wrapModelError('path "initial", initial state', error);
      }
    });
  }
  for (const modelPath of plan.paths) {
    await runWithContext(async (ctx) => {
      try {
        await adapter.assertState(oracle.initial, ctx, {
          path: modelPath.description,
          index: 0,
          targetState: modelPath.targetState,
        });
      } catch (error) {
        throw wrapModelError(`path "${modelPath.description}", initial state`, error);
      }

      for (const [index, step] of modelPath.steps.entries()) {
        totalSteps++;
        let event: E;
        let by: unknown;
        if (oracle.parseSender) {
          const { by: sender, ...raw } = step.event as Sent<E> & Record<string, unknown>;
          event = raw as E;
          by = sender;
        } else {
          event = step.event as E;
        }
        const meta: ModelStepMeta<S, By> = {
          path: modelPath.description,
          index: index + 1,
          before: step.before,
          after: step.after,
          allowed: step.allowed,
          by: by as By,
          ...(step.out !== undefined ? { out: step.out } : {}),
        };
        const label = `path "${modelPath.description}", step ${index + 1} (${event.type}${step.allowed ? "" : ", refused"})`;
        try {
          if (!step.allowed && adapter.assertRefusal) {
            await adapter.assertRefusal(step.event as ModelInput<E, By>, step.before, ctx, meta);
          } else {
            const plainEvents: Record<string, unknown> = {}; for (const [name, fn] of Object.entries(adapter.events)) { const cleaned = mbtText(name); if (Object.hasOwn(plainEvents, cleaned)) throw new Error(`model handler name collision after spelling normalisation: ${cleaned}`); plainEvents[cleaned] = fn }
            const handler = plainEvents[mbtText(event.type)] as
              | ((ev: E, c: Ctx, m: ModelStepMeta<S, By>) => void | Promise<void>)
              | undefined;
            if (typeof handler !== "function") {
              throw new Error(`No handler registered for event type "${event.type}"`);
            }
            await handler(event, ctx, meta);
          }
        } catch (error) {
          throw wrapModelError(label, error);
        }
        try {
          await adapter.assertState(step.after, ctx, {
            path: modelPath.description,
            index: index + 1,
            targetState: modelPath.targetState,
            step,
            by: by as By,
          });
        } catch (error) {
          throw wrapModelError(`${label}, state assertion`, error);
        }
      }
    });
  }

  return {
    strategy: plan.strategy,
    paths: plan.paths.length,
    steps: totalSteps,
    coverage: plan.coverage,
  };
}
