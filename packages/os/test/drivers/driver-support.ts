// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"; spec/os/build/androidBuild.md, "Story: Replace published APKs only with this run's verified set"
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { Effect, Exit } from "effect";

export async function runDriverStdin<Event, State>(
  target: {
    reset(): void | Promise<void>;
    dispatch(key: string, event: Event): unknown | Promise<unknown>;
    observe(key: string): State | Promise<State>;
    observeOutput?(key: string): unknown | Promise<unknown>;
    [Symbol.asyncDispose]?: () => Promise<void>;
  },
  key: string,
  includeOutput = false,
): Promise<void> {
  for await (const line of readline.createInterface({ input: process.stdin })) {
    if (line.trim() === "") continue;
    const event = (JSON.parse(line) as { event?: Event }).event;
    if (event === undefined) await target.reset();
    else await target.dispatch(key, event);
    const state = await target.observe(key);
    const out = includeOutput && event !== undefined ? await target.observeOutput?.(key) : undefined;
    process.stdout.write(`${JSON.stringify(includeOutput ? { state, out } : { state })}\n`);
  }
  await target[Symbol.asyncDispose]?.();
}

export function storedMachineDriver<Event, State, Store extends {
  readonly machine: {
    send(event: Event): Effect.Effect<State, { readonly _tag: string }>;
    receive(raw: unknown): Effect.Effect<State, { readonly _tag: string }>;
    get(): Effect.Effect<State>;
  };
}>(
  prefix: string,
  label: string,
  open: (key: string, root: string) => Effect.Effect<Store, unknown>,
) {
  const roots = new Map<string, string>();
  const rootOf = (key: string): string => {
    let dir = roots.get(key);
    if (dir === undefined) {
      dir = mkdtempSync(path.join(tmpdir(), prefix));
      roots.set(key, dir);
    }
    return dir;
  };
  const opened = (key: string) => open(key, rootOf(key));
  const settle = async (
    key: string,
    step: (store: Store) => Effect.Effect<State, { readonly _tag: string }>,
  ): Promise<"accepted" | "refused"> => {
    const exit = await Effect.runPromiseExit(Effect.flatMap(opened(key), step));
    if (Exit.isSuccess(exit)) return "accepted";
    const tags = exit.cause.reasons.flatMap((reason) =>
      reason._tag === "Fail" && typeof reason.error === "object" && reason.error !== null && "_tag" in reason.error && typeof reason.error._tag === "string"
        ? [reason.error._tag]
        : [],
    );
    if (tags.includes("Rejected") || tags.includes("NotAnEvent")) return "refused";
    throw new Error(`${label} failed: ${String(exit.cause)}`);
  };
  const reset = (): void => {
    for (const root of roots.values()) rmSync(root, { recursive: true, force: true });
    roots.clear();
  };
  return {
    reset,
    dispatch: (key: string, event: Event) => settle(key, (store) => store.machine.send(event)),
    receive: (key: string, raw: unknown) => settle(key, (store) => store.machine.receive(raw)),
    observe: (key: string) => Effect.runPromise(Effect.flatMap(opened(key), (store) => store.machine.get())),
    [Symbol.asyncDispose]: () => Effect.runPromise(Effect.sync(reset)),
  };
}
