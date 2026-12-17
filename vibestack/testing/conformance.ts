// A conformance driver for an application written with Effect (SPEC.md, "Conformance"): test/drivers/<name>.ts
// exports one, and the traces stage of `pnpm check` runs it.
import { ManagedRuntime, type Effect, type Layer } from "effect";
import type { Driver, Filed, Outcome } from "../conformance.ts";

/** How an application written with Effect is reached; `R` is what `layer` provides. */
export interface EffectDriver<E, V, R> {
  dispatch(key: string, event: E, by?: unknown): Effect.Effect<Outcome, unknown, R>;
  observe(key: string): Effect.Effect<V, unknown, R>;
  observeOutput?(key: string): Effect.Effect<unknown, unknown, R>;
  observeReceipts?(key: string): Effect.Effect<readonly Filed[], unknown, R>;
  receive?(key: string, raw: unknown, by?: unknown): Effect.Effect<Outcome, unknown, R>;
}

/**
 * A driver from Effect code. Each `reset` releases the runtime and builds `layer` again, so every trace starts from
 * a fresh application and its finalizers run; a layer with `TestClock.layer()` lets the driver move time.
 */
export function driverKeyText(value: string): string {
  const stripped = value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim()
  const plain = stripped.startsWith("{") && stripped.endsWith("}") ? stripped.slice(1, -1) : stripped
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(plain) ? plain.toLowerCase() : stripped
}

export function effectDriver<E, V, R, LE>(layer: Layer.Layer<R, LE>, app: EffectDriver<E, V, R>): Driver<E, V> & AsyncDisposable {
  let runtime = ManagedRuntime.make(layer);
  const observeOutput = app.observeOutput?.bind(app), observeReceipts = app.observeReceipts?.bind(app), receive = app.receive?.bind(app);
  return {
    reset: async () => { await runtime.dispose(); runtime = ManagedRuntime.make(layer); },
    dispatch: (key, event, by) => runtime.runPromise(app.dispatch(driverKeyText(key), event, by)),
    observe: (key) => runtime.runPromise(app.observe(driverKeyText(key))),
    ...observeOutput && { observeOutput: (key: string) => runtime.runPromise(observeOutput(driverKeyText(key))) },
    ...observeReceipts && { observeReceipts: (key: string) => runtime.runPromise(observeReceipts(driverKeyText(key))) },
    ...receive && { receive: (key: string, raw: unknown, by?: unknown) => runtime.runPromise(receive(driverKeyText(key), raw, by)) },
    [Symbol.asyncDispose]: () => runtime.dispose(),
  };
}
