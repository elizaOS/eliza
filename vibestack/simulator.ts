import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

export const TABLE = "table.json";
export const compiledAs = (name: string) => `${name}.expr.json`;

/** What a job is asked of this process (run.ts, `serve`): a command and its arguments, in a directory that holds its files. */
export interface Job { cwd: string; args: string[] }
/** What this process says while it runs: that it is ready, what a job writes, and how the job ended. */
export type Said = { ready: true } | { stream: "stdout" | "stderr"; chunk: string } | { status: number };

const loadQuint = async () => ({
  ...await import("@informalsystems/quint/dist/src/cliCommands.js"),
  ...await import("@informalsystems/quint/dist/src/cliHelpers.js"),
  ...await import("@informalsystems/quint/dist/src/cliReporting.js"),
  ...await import("@informalsystems/quint/dist/src/itf.js"),
  ...await import("@informalsystems/quint/dist/src/jsonHelper.js"),
  ...await import("@informalsystems/quint/dist/src/rust/binaryManager.js"),
  ...await import("@informalsystems/quint/dist/src/rust/helpers.js"),
  json: createRequire(import.meta.resolve("@informalsystems/quint/package.json"))("json-bigint") as { stringify(value: unknown, replacer: (key: string, value: unknown) => unknown): string },
});
type Quint = Awaited<ReturnType<typeof loadQuint>>;

/** `quint typecheck --out <out> <input>`: the IR, or the errors, written where the CLI writes them. */
async function typecheck(quint: Quint, input: string, out: string) {
  const typed = await (await (await quint.load({ input, out })).asyncChain(quint.parse)).asyncChain(quint.typecheck);
  quint.writeOutputToJson(out, typed.isRight() ? typed.value : typed.value.stage);
  return typed.isRight() ? 0 : 1;
}

async function compile(quint: Quint, input: string, main: string) {
  const typed = (await quint.typecheck((await quint.parse((await quint.load({ input, main })).unwrap())).unwrap())).unwrap();
  const names = typed.modules.find((m) => m.name === main)?.declarations.flatMap((d) => (d.kind === "def" && (d.qualifier === "val" || d.qualifier === "action") ? [d.name] : [])) ?? [];
  for (const name of names) fs.writeFileSync(compiledAs(name), quint.json.stringify(quint.toExpr(typed, name).unwrap(), quint.bigintCheckerReplacer));
  fs.writeFileSync(TABLE, quint.json.stringify(typed.resolver.table, quint.bigintCheckerReplacer));
  return 0;
}

let evaluating: ChildProcess | undefined;

/**
 * What `quint run` does with the compiled harness: Quint's evaluator is given the table and expressions as compile wrote
 * them, in the input Quint's own wrapper writes, and the traces it finds are written as `quint run --out-itf` writes them.
 */
async function run(quint: Quint, input: string, o: { main: string; step: string; invariant: string; samples: number; steps: number; traces: number; threads: number; seed: bigint; mbt: boolean; itf: string }) {
  const text = (file: string) => fs.readFileSync(file, "utf8");
  const parsed = `{"modules":[],"table":${text(TABLE)},"main":${JSON.stringify(o.main)},"init":${text(compiledAs("init"))},"step":${text(compiledAs(o.step))},"invariants":[${text(compiledAs(o.invariant))}],"witnesses":[]}`;
  const request = `{"parsed":${parsed},"source":${JSON.stringify(path.resolve(input))},"nruns":${o.samples},"nsteps":${o.steps},"ntraces":${o.traces},"nthreads":${Math.min(o.samples, o.threads)},"seed":${o.seed},"mbt":${o.mbt},"verbosity":2}`;
  const evaluator = evaluating = spawn(await quint.getRustEvaluatorPath(), ["simulate-from-stdin"], { stdio: ["pipe", "pipe", "pipe"] });
  evaluator.stdin!.on("error", () => {});
  evaluator.stdin!.end(request);
  let answer = "";
  createInterface({ input: evaluator.stdout!, terminal: false }).on("line", (line) => { if (line.trimStart()[0] !== "{") console.log(line); else answer = line; });
  evaluator.stderr!.resume();
  const [code, killed] = await new Promise<[number | null, NodeJS.Signals | null]>((settle) => {
    evaluator.once("error", () => settle([null, null]));
    evaluator.once("close", (exit, by) => settle([exit, by]));
  });
  evaluating = undefined;
  if (code !== 0 || killed) return 2;
  const result = quint.parseJsonBig(answer);
  const traces = (result.bestTraces as { result: boolean; states: Parameters<Quint["ofItf"]>[0] }[]).map((trace) => ({ ok: trace.result, states: quint.ofItf(trace.states) }));
  const first = traces[0]?.states[0];
  if (first) {
    const onTrace = quint.prepareOnTrace(input, o.itf, o.traces, o.mbt);
    const vars = first.kind === "app" ? first.args.flatMap((arg, i) => i % 2 === 0 && arg.kind === "str" ? [arg.value] : []) : [];
    traces.forEach((trace, index) => onTrace(index, trace.ok ? "ok" : "violation", vars, trace.states));
  }
  if (result.status === "violation") console.error("error: Invariant violated");
  return result.status === "ok" ? 0 : result.status === "violation" ? 1 : 2;
}

function answer(quint: Quint, args: string[]) {
  const text = { type: "string", default: "" } as const;
  const { positionals: [command, input], values } = parseArgs({ args, allowPositionals: true, options: { out: text, main: text, step: text, invariant: text, "max-samples": text, "max-steps": text, "n-traces": text, "n-threads": text, seed: text, mbt: { type: "boolean", default: false }, "out-itf": text } });
  if (command === "typecheck") return typecheck(quint, input, values.out);
  if (command === "compile") return compile(quint, input, values.main);
  return run(quint, input, { main: values.main, step: values.step, invariant: values.invariant, samples: Number(values["max-samples"]), steps: Number(values["max-steps"]), traces: Number(values["n-traces"]), threads: Number(values["n-threads"]), seed: BigInt(values.seed), mbt: values.mbt, itf: values["out-itf"] });
}

if (import.meta.main) {
  const say = (said: Said) => process.send!(said);
  for (const stream of ["stdout", "stderr"] as const) {
    process[stream].write = (chunk: string | Uint8Array, ...rest: unknown[]) => {
      say({ stream, chunk: typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8") });
      const done = rest.find((r) => typeof r === "function");
      if (done) (done as () => void)();
      return true;
    };
  }
  process.once("disconnect", () => {
    evaluating?.kill("SIGKILL");
    process.exit();
  });
  const quint = await loadQuint();
  process.on("message", async ({ cwd, args }: Job) => {
    let status: number;
    try {
      process.chdir(cwd);
      status = await answer(quint, args);
    } catch (error) {
      console.error(error instanceof Error ? error.stack : String(error));
      status = 1;
    }
    say({ status });
  });
  say({ ready: true });
}
