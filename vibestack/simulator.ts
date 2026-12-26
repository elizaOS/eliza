import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";
import type * as BinaryManager from "@informalsystems/quint/dist/src/rust/binaryManager.js";
import type * as CliCommands from "@informalsystems/quint/dist/src/cliCommands.js";
import type * as CliHelpers from "@informalsystems/quint/dist/src/cliHelpers.js";
import type * as CliReporting from "@informalsystems/quint/dist/src/cliReporting.js";
import type * as JsonHelper from "@informalsystems/quint/dist/src/jsonHelper.js";
import type * as RustHelpers from "@informalsystems/quint/dist/src/rust/helpers.js";

export const TABLE = "table.json";
export const compiledAs = (name: string) => `${name}.expr.json`;

/** What a job is asked of this process (run.ts, `serve`): a command and its arguments, in a directory that holds its files. */
export interface Job { cwd: string; args: string[] }
/** What this process says while it runs: that it is ready, what a job writes, and how the job ended. */
export type Said = { ready: true } | { stream: "stdout" | "stderr"; chunk: string } | { status: number; retire?: true };

const RUNNABLE_ACTION = /^(?:(?:init|step|probe)$|eval_witnessStep_|eval_.+__[12]$)/;
const TABLE_CACHE_MAX_ENTRIES = 8;
const TABLE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const MAX_EVALUATOR_STDOUT_BYTES = 256 * 1024 * 1024;
const MAX_EVALUATOR_STDERR_BYTES = 64 * 1024;
const NEEDS_JSON_BIG = /(?:^|[:[,\s])-?\d{16,}|"(?:constructor|__proto__)"\s*:/;
const UNSERIALIZABLE = Symbol("unserializable");

const tableCache = new Map<string, Buffer>();
let tableCacheBytes = 0;

function readTableBuffer(file: string): Buffer {
  const stat = fs.statSync(file, { bigint: true });
  const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const hit = tableCache.get(key);
  if (hit) {
    tableCache.delete(key);
    tableCache.set(key, hit);
    return hit;
  }
  const buf = fs.readFileSync(file);
  if (buf.length <= TABLE_CACHE_MAX_BYTES) {
    while (tableCache.size >= TABLE_CACHE_MAX_ENTRIES || tableCacheBytes + buf.length > TABLE_CACHE_MAX_BYTES) {
      const oldest = tableCache.keys().next().value;
      if (oldest === undefined) break;
      tableCacheBytes -= tableCache.get(oldest)!.length;
      tableCache.delete(oldest);
    }
    tableCache.set(key, buf);
    tableCacheBytes += buf.length;
  }
  return buf;
}

const loadParser = (() => {
  let pending: Promise<{
    load: typeof CliCommands.load;
    parse: typeof CliCommands.parse;
    typecheck: typeof CliCommands.typecheck;
    toExpr: typeof CliHelpers.toExpr;
    writeOutputToJson: typeof CliReporting.writeOutputToJson;
    bigintCheckerReplacer: typeof RustHelpers.bigintCheckerReplacer;
    json: { stringify(value: unknown, replacer: (key: string, value: unknown) => unknown): string };
  }> | undefined;
  return () => pending ??= Promise.all([
    import("@informalsystems/quint/dist/src/cliCommands.js"),
    import("@informalsystems/quint/dist/src/cliHelpers.js"),
    import("@informalsystems/quint/dist/src/cliReporting.js"),
    import("@informalsystems/quint/dist/src/rust/helpers.js"),
  ]).then(([commands, helpers, reporting, rustHelpers]) => ({
    load: commands.load,
    parse: commands.parse,
    typecheck: commands.typecheck,
    toExpr: helpers.toExpr,
    writeOutputToJson: reporting.writeOutputToJson,
    bigintCheckerReplacer: rustHelpers.bigintCheckerReplacer,
    json: createRequire(import.meta.resolve("@informalsystems/quint/package.json"))("json-bigint") as { stringify(value: unknown, replacer: (key: string, value: unknown) => unknown): string },
  }));
})();

const loadJsonBig = (() => {
  let pending: Promise<typeof JsonHelper.parseJsonBig> | undefined;
  return () => pending ??= import("@informalsystems/quint/dist/src/jsonHelper.js").then((m) => m.parseJsonBig);
})();

const getEvaluatorPath = (() => {
  let binaryManager: Promise<typeof BinaryManager> | undefined;
  let cachedPath: string | undefined;
  return async (): Promise<string> => {
    if (cachedPath && fs.existsSync(cachedPath)) return cachedPath;
    const mod = await (binaryManager ??= import("@informalsystems/quint/dist/src/rust/binaryManager.js"));
    const resolved = await mod.getRustEvaluatorPath();
    cachedPath = resolved;
    return resolved;
  };
})();

/** `quint typecheck --out <out> <input>`: the IR, or the errors, written where the CLI writes them. */
async function typecheck(input: string, out: string) {
  const quint = await loadParser();
  const typed = await (await (await quint.load({ input, out })).asyncChain(quint.parse)).asyncChain(quint.typecheck);
  quint.writeOutputToJson(out, typed.isRight() ? typed.value : typed.value.stage);
  return typed.isRight() ? 0 : 1;
}

async function compile(input: string, main: string) {
  const quint = await loadParser();
  const typed = (await quint.typecheck((await quint.parse((await quint.load({ input, main })).unwrap())).unwrap())).unwrap();
  const names = typed.modules.find((m) => m.name === main)?.declarations.flatMap((d) =>
    (d.kind === "def" && (d.qualifier === "val" || (d.qualifier === "action" && RUNNABLE_ACTION.test(d.name))) ? [d.name] : [])) ?? [];
  for (const name of names) fs.writeFileSync(compiledAs(name), quint.json.stringify(quint.toExpr(typed, name).unwrap(), quint.bigintCheckerReplacer));
  fs.writeFileSync(TABLE, quint.json.stringify(typed.resolver.table, quint.bigintCheckerReplacer));
  return 0;
}

/** The file an `evaluate` writes: one state, whose fields are the values asked for. */
export const VALUES = "values.itf.json";

/**
 * `evaluate <input> --main <module> --out <ir>`: the IR of a typecheck, or its errors, where a typecheck writes them;
 * and, where there is no error, the value of every `pure val` of the module named `eval_…`, as one state of a trace.
 * Quint evaluates them here, in this process: nothing is simulated.
 */
async function evaluate(input: string, main: string, out: string) {
  const quint = await loadParser();
  const typed = await (await (await quint.load({ input, main, out })).asyncChain(quint.parse)).asyncChain(quint.typecheck);
  quint.writeOutputToJson(out, typed.isRight() ? typed.value : typed.value.stage);
  if (typed.isLeft()) return 1;
  const names = typed.value.modules.find((m) => m.name === main)?.declarations.flatMap((d) => (d.kind === "def" && d.qualifier === "pureval" && d.name.startsWith("eval_") ? [d.name] : [])) ?? [];
  const [{ Evaluator }, { newTraceRecorder }, { newRng }, { toItf }] = await Promise.all([
    import("@informalsystems/quint/dist/src/runtime/impl/evaluator.js"),
    import("@informalsystems/quint/dist/src/runtime/trace.js"),
    import("@informalsystems/quint/dist/src/rng.js"),
    import("@informalsystems/quint/dist/src/itf.js"),
  ]);
  const rng = newRng(1n);
  const evaluator = new Evaluator(typed.value.resolver.table, newTraceRecorder(0, rng, 1), rng);
  const asked = quint.toExpr(typed.value, `{ ${names.map((name) => `${name}: ${name}`).join(", ")} }`).unwrap();
  const state = evaluator.evaluate(asked);
  if (state.isLeft()) {
    // Which of them could not be computed, each on its own, for the error to name what was asked.
    for (const name of names) {
      const one = evaluator.evaluate(quint.toExpr(typed.value, name).unwrap());
      if (one.isLeft()) console.error(`error: ${name}: ${one.value.message ?? one.value.code}`);
    }
    return 2;
  }
  const trace = toItf(names, [state.value]);
  if (trace.isLeft()) {
    console.error(`error: ${trace.value}`);
    return 2;
  }
  fs.writeFileSync(VALUES, quint.json.stringify(trace.value, quint.bigintCheckerReplacer));
  return 0;
}

function expandOutItf(template: string, index: number, autoAppend: boolean): string {
  if (template.includes("{seq}")) return template.replaceAll("{seq}", String(index));
  if (autoAppend) {
    const parts = template.split(".");
    parts[0] += `${index}`;
    return parts.join(".");
  }
  return template;
}

function bigIntText(value: unknown): string | undefined {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return `${BigInt(value)}`;
  if (typeof value === "string") return `${BigInt(value)}`;
  if (value !== null && typeof value === "object") {
    const bn = value as { _isBigNumber?: unknown; isBigNumber?: unknown; isInteger?: () => boolean; toFixed?: (dp?: number) => string };
    if ((bn._isBigNumber === true || bn.isBigNumber === true) && typeof bn.toFixed === "function" && (typeof bn.isInteger !== "function" || bn.isInteger())) {
      return `${BigInt(bn.toFixed(0))}`;
    }
  }
  return undefined;
}

function normalizeItf(value: unknown): unknown {
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return { "#bigint": `${BigInt(value)}` };
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const item = normalizeItf(value[i]);
      if (item === UNSERIALIZABLE) return UNSERIALIZABLE;
      out[i] = item;
    }
    return out;
  }
  if (value !== null && typeof value === "object") {
    const bareBig = bigIntText(value);
    if (bareBig !== undefined) return { "#bigint": bareBig };
    const obj = value as Record<string, unknown>;
    if (obj["#bigint"] !== undefined) {
      const text = bigIntText(obj["#bigint"]);
      if (text === undefined) throw new Error(`internal error: unhandled ITF #bigint ${String(obj["#bigint"])}`);
      return { "#bigint": text };
    }
    if (obj["#tup"] !== undefined) {
      const tup = obj["#tup"] as unknown[];
      const out = new Array(tup.length);
      for (let i = 0; i < tup.length; i++) {
        const item = normalizeItf(tup[i]);
        if (item === UNSERIALIZABLE) return UNSERIALIZABLE;
        out[i] = item;
      }
      return { "#tup": out };
    }
    if (obj["#set"] !== undefined) {
      const set = obj["#set"] as unknown[];
      const out = new Array(set.length);
      for (let i = 0; i < set.length; i++) {
        const item = normalizeItf(set[i]);
        if (item === UNSERIALIZABLE) return UNSERIALIZABLE;
        out[i] = item;
      }
      return { "#set": out };
    }
    if (obj["#unserializable"] !== undefined) return UNSERIALIZABLE;
    if (obj["#map"] !== undefined) {
      const pairs = obj["#map"] as [unknown, unknown][];
      const out = new Array(pairs.length);
      for (let i = 0; i < pairs.length; i++) {
        const k = normalizeItf(pairs[i][0]);
        const v = normalizeItf(pairs[i][1]);
        if (k === UNSERIALIZABLE || v === UNSERIALIZABLE) return UNSERIALIZABLE;
        out[i] = [k, v];
      }
      return { "#map": out };
    }
    const keys = Object.keys(obj);
    if (keys.length === 1 && obj.tag !== undefined) {
      if (obj.tag === "UNIT") return { "#tup": [] };
      const tag = normalizeItf(obj.tag);
      return tag === UNSERIALIZABLE ? UNSERIALIZABLE : { tag };
    }
    if (keys.length === 2 && obj.tag !== undefined && obj.value !== undefined) {
      const tag = normalizeItf(obj.tag);
      const val = normalizeItf(obj.value);
      return tag === UNSERIALIZABLE || val === UNSERIALIZABLE ? UNSERIALIZABLE : { tag, value: val };
    }
    const out: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === "#meta" || k.startsWith("__")) continue;
      const v = normalizeItf(obj[k]);
      if (v === UNSERIALIZABLE) return UNSERIALIZABLE;
      out[k] = v;
    }
    return out;
  }
  throw new Error(`internal error: unhandled ITF value ${String(value)}`);
}

let evaluating: ChildProcess | undefined;

/**
 * What `quint run` does with the compiled harness: Quint's evaluator is given the table and expressions as compile wrote
 * them, in the input Quint's own wrapper writes, and the traces it finds are written as `quint run --out-itf` writes them.
 */
async function run(input: string, o: { main: string; step: string; invariant: string; samples: number; steps: number; traces: number; threads: number; seed: bigint; mbt: boolean; itf: string }) {
  const text = (file: string) => fs.readFileSync(file, "utf8");
  const tableBuf = readTableBuffer(TABLE);
  const prefix = `{"parsed":{"modules":[],"table":`;
  const suffix = `,"main":${JSON.stringify(o.main)},"init":${text(compiledAs("init"))},"step":${text(compiledAs(o.step))},"invariants":[${text(compiledAs(o.invariant))}],"witnesses":[]},"source":${JSON.stringify(path.resolve(input))},"nruns":${o.samples},"nsteps":${o.steps},"ntraces":${o.traces},"nthreads":${Math.min(o.samples, o.threads)},"seed":${o.seed},"mbt":${o.mbt},"verbosity":0}`;
  const evaluator = evaluating = spawn(await getEvaluatorPath(), ["simulate-from-stdin"], { stdio: ["pipe", "pipe", "pipe"] });
  evaluator.stdin!.on("error", () => {});
  evaluator.stdin!.write(prefix);
  evaluator.stdin!.write(tableBuf);
  evaluator.stdin!.end(suffix);
  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stdoutOverflow = false;
  evaluator.stdout!.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes > MAX_EVALUATOR_STDOUT_BYTES) {
      if (!stdoutOverflow) {
        stdoutOverflow = true;
        evaluator.kill("SIGKILL");
      }
      return;
    }
    stdoutChunks.push(chunk);
  });
  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  evaluator.stderr!.on("data", (chunk: Buffer) => {
    if (stderrBytes >= MAX_EVALUATOR_STDERR_BYTES) return;
    const keep = chunk.subarray(0, MAX_EVALUATOR_STDERR_BYTES - stderrBytes);
    stderrChunks.push(keep);
    stderrBytes += keep.length;
  });
  const [code, killed] = await new Promise<[number | null, NodeJS.Signals | null]>((settle) => {
    evaluator.once("error", () => settle([null, null]));
    evaluator.once("close", (exit, by) => settle([exit, by]));
  });
  evaluating = undefined;
  if (stdoutOverflow) {
    console.error(`error: Quint evaluator output exceeded ${MAX_EVALUATOR_STDOUT_BYTES} bytes`);
    return 2;
  }
  let answer = "";
  const fullStdout = stdoutChunks.length === 1 ? stdoutChunks[0].toString("utf8") : Buffer.concat(stdoutChunks).toString("utf8");
  for (let start = 0; start < fullStdout.length;) {
    const nl = fullStdout.indexOf("\n", start);
    const end = nl < 0 ? fullStdout.length : nl;
    const lineEnd = end > start && fullStdout.charCodeAt(end - 1) === 13 ? end - 1 : end;
    let firstNonSpace = start;
    while (firstNonSpace < lineEnd && fullStdout.charCodeAt(firstNonSpace) <= 32) firstNonSpace++;
    if (firstNonSpace < lineEnd && fullStdout.charCodeAt(firstNonSpace) === 123) {
      answer = fullStdout.slice(start, lineEnd);
    } else if (lineEnd > start || nl >= 0) {
      console.log(fullStdout.slice(start, lineEnd));
    }
    if (nl < 0) break;
    start = nl + 1;
  }
  if (code !== 0 || killed) {
    if (stderrChunks.length) console.error(Buffer.concat(stderrChunks).toString("utf8").trimEnd());
    return 2;
  }
  const result = NEEDS_JSON_BIG.test(answer) ? (await loadJsonBig())(answer) : JSON.parse(answer);
  const bestTraces = result.bestTraces as { result: boolean; states: { states: Record<string, unknown>[] } }[];
  const first = bestTraces[0]?.states.states[0];
  if (first && o.itf) {
    const firstNormalized = normalizeItf(first);
    if (firstNormalized !== UNSERIALIZABLE && firstNormalized !== null && typeof firstNormalized === "object" && !Array.isArray(firstNormalized)) {
      const baseVars = Object.keys(firstNormalized);
      const vars = o.mbt ? [...baseVars, "mbt::actionTaken", "mbt::nondetPicks"] : baseVars;
      const cwd = process.cwd();
      const description = `Created by Quint on ${new Date().toString()}`;
      const timestamp = Date.now();
      const bundleMode = o.itf.endsWith("bundle.itf.json");
      const bundledPayloads: unknown[] = [];
      for (let index = 0; index < bestTraces.length; index++) {
        const trace = bestTraces[index];
        const rawStates = trace.states.states;
        const states: Record<string, unknown>[] = [];
        let ok = true;
        for (let i = 0; i < rawStates.length; i++) {
          const norm = index === 0 && i === 0 ? firstNormalized : normalizeItf(rawStates[i]);
          if (norm === UNSERIALIZABLE || norm === null || typeof norm !== "object" || Array.isArray(norm)) {
            console.error(`ITF conversion failed on ${index}: Unexpected expression`);
            ok = false;
            break;
          }
          states.push({ "#meta": { index: i }, ...(norm as Record<string, unknown>) });
        }
        if (!ok) continue;
        const payload = {
          "#meta": {
            format: "ITF",
            "format-description": "https://apalache-mc.org/docs/adr/015adr-trace.html",
            source: input,
            status: trace.result ? "ok" : "violation",
            description,
            timestamp,
          },
          vars,
          states,
        };
        if (bundleMode) {
          bundledPayloads.push(payload);
        } else {
          const filename = expandOutItf(o.itf, index, o.traces > 1);
          fs.writeFileSync(path.resolve(cwd, filename), JSON.stringify(payload));
        }
      }
      if (bundleMode && bundledPayloads.length > 0) {
        fs.writeFileSync(path.resolve(cwd, o.itf), JSON.stringify(bundledPayloads));
      }
    }
  }
  if (result.status === "violation") console.error("error: Invariant violated");
  return result.status === "ok" ? 0 : result.status === "violation" ? 1 : 2;
}

export function simulatorCountOf(raw: string): number | undefined {
  if (raw === "") return 0;
  return /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : undefined;
}

export function simulatorSeedOf(raw: string): bigint | undefined {
  if (raw === "") return 0n;
  return /^-?\d+$/.test(raw.trim()) ? BigInt(raw.trim()) : undefined;
}

function answer(args: string[]) {
  const text = { type: "string", default: "" } as const;
  const { positionals: [command, input], values } = parseArgs({ args, allowPositionals: true, options: { out: text, main: text, step: text, invariant: text, "max-samples": text, "max-steps": text, "n-traces": text, "n-threads": text, seed: text, mbt: { type: "boolean", default: false }, "out-itf": text } });
  if (command === "typecheck") return typecheck(input, values.out);
  if (command === "compile") return compile(input, values.main);
  if (command === "evaluate") return evaluate(input, values.main, values.out);
  const samples = simulatorCountOf(values["max-samples"]), steps = simulatorCountOf(values["max-steps"]), traces = simulatorCountOf(values["n-traces"]), threads = simulatorCountOf(values["n-threads"]), seed = simulatorSeedOf(values.seed);
  if (samples === undefined || steps === undefined || traces === undefined || threads === undefined || seed === undefined) throw new Error("--max-samples, --max-steps, --n-traces, --n-threads, and --seed take written decimal numbers");
  return run(input, { main: values.main, step: values.step, invariant: values.invariant, samples, steps, traces, threads, seed, mbt: values.mbt, itf: values["out-itf"] });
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
  process.on("message", async ({ cwd, args }: Job) => {
    let status: number;
    try {
      process.chdir(cwd);
      status = await answer(args);
    } catch (error) {
      console.error(error instanceof Error ? error.stack : String(error));
      status = 1;
    }
    say({ status });
  });
  say({ ready: true });
}
