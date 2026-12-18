import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { entry, executableDigest, installedProgram, inSteadyCheck, recall, recoverIsolatedProgram, stableInstallation, store, steady, dafnyLauncher, verifierIdentity, verifyIsolatedProgram, type Memory } from "./cache.ts";
import { InstallationChanged } from "./installed.ts";
import { programKey } from "./memory.ts";
import { NEEDS_DAFNY, exec, relativeTo, serve, stamp, writeWhole } from "./run.ts";

const SIMULATOR = path.join(import.meta.dirname, `simulator${path.extname(import.meta.filename)}`);
const LSC_WORKER = path.join(import.meta.dirname, `lsc-worker${path.extname(import.meta.filename)}`);
const TABLE = "table.json";
const SHARED_THRESHOLD = 4096;

/** A file a tool reads: its text, and what of the text decides the run, which is what the run is remembered under. */
// eslint-disable-next-line no-control-regex
export function toolRunText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

export function toolRunSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "")
}

const TOOL_RUN_FIELDS = new Set([]);

export function toolRunValue(value: unknown, seen: WeakMap<object, unknown> = new WeakMap(), field?: string): unknown {
  // Keys only: every string value round-trips verbatim (whitespace, line
  // breaks, ZWNJ/ZWJ included). Non-plain values pass through,
  // cycles/shared references stay shared via the memo, colliding keys
  // keep the first value, and __proto__ lands as an own property.
  if (typeof value === "string") return field !== undefined && TOOL_RUN_FIELDS.has(field) ? toolRunText(value) : value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return seen.get(value);
    const items: unknown[] = [];
    seen.set(value, items);
    for (const item of value) items.push(toolRunValue(item, seen, field));
    return items;
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return seen.get(value);
    const plain: Record<string, unknown> = {};
    seen.set(value, plain);
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const name = toolRunText(key);
      if (Object.hasOwn(plain, name)) continue;
      Object.defineProperty(plain, name, { value: toolRunValue(item, seen, name), enumerable: true, writable: true, configurable: true });
    }
    return plain;
  }
  return value;
}

export function toolRunName(value: unknown): string {
  return typeof value === "string" ? toolRunText(value) : ""
}

export interface Input { text: string; key: string; sharedKey?: string; binaryFrom?: string }

export interface ActOptions {
  maxCores?: number;
  /** Run the tool even where a kept run answers, and keep the new run in its place: for a kept run its reader found unreadable. */
  again?: boolean;
}

const isolatedEnv = (() => {
  let baseKeys: string[] = [];
  let baseVals: (string | undefined)[] = [];
  let cached: Readonly<NodeJS.ProcessEnv> | undefined;
  return () => {
    const keys = Object.keys(process.env);
    let same = cached !== undefined && keys.length === baseKeys.length;
    if (same) {
      for (let i = 0; i < keys.length; i++) {
        if (keys[i] !== baseKeys[i] || process.env[keys[i]] !== baseVals[i]) { same = false; break; }
      }
    }
    if (!same) {
      baseKeys = keys;
      baseVals = keys.map((k) => process.env[k]);
      cached = Object.freeze({ ...process.env, NODE_PATH: undefined, NODE_OPTIONS: undefined, NODE_PRESERVE_SYMLINKS: undefined, NODE_PRESERVE_SYMLINKS_MAIN: undefined });
    }
    return cached!;
  };
})();

/**
 * Give a run `input` at `target` as a hard link to the blob of its text in `sharedDir`, so that runs reading the same
 * text share one file. A blob's name vouches for nothing: anyone can leave a file of that name, and an edit to a run's
 * copy edits the blob. So a link to a blob found there is read back and kept only if it holds the text; otherwise the
 * blob is written anew, and where no link can be made, the run gets a file of its own.
 */
function writeSharedInput(sharedDir: string, target: string, input: Input) {
  const rawKey = input.sharedKey;
  const safeKey = rawKey !== undefined && /^[A-Za-z0-9._-]+$/.test(rawKey) && !rawKey.includes("..")
    ? rawKey
    : createHash("sha256").update(input.text).digest("hex");
  const blob = path.join(sharedDir, `${safeKey}.blob`);
  const bytes = Buffer.from(input.text);
  const link = () => { try { fs.linkSync(blob, target); return true; } catch { return false; } };
  const matches = () => {
    const stat = fs.statSync(target, { throwIfNoEntry: false });
    return stat?.size === bytes.length && fs.readFileSync(target).equals(bytes);
  };
  if (link()) {
    if (matches()) return;
    fs.rmSync(target, { force: true });
  }
  try { writeWhole(blob, bytes); } catch { return fs.writeFileSync(target, bytes); }
  if (link()) {
    if (matches()) return;
    fs.rmSync(target, { force: true });
  }
  fs.writeFileSync(target, bytes);
}

/** What a run of a tool said: its exit status, all it wrote to the terminal, and every file it wrote beside its inputs. */
export interface Ran { ok: boolean; status: number; out: string; stderr: string; stopped?: string; files: Record<string, string> }

/** Whether Quint ended a simulation by finding a state that breaks the invariant: its last word, never its output. */
export const violated = (r: Pick<Ran, "status" | "stderr">) => r.status === 1 && /(?:^|\n)error: Invariant violated$/.test(toolRunSource(r.stderr).trimEnd());

/** Whether a simulation reached its answer: the invariant held or broke, and its traces are written. */
export const completed = (r: Ran) => (r.ok || violated(r)) && Object.keys(r.files).some((f) => toolRunText(f).endsWith(".itf.json"));

/**
 * Whether every JSON file a run wrote parses. One that does not was damaged where it ran (a bit flipped in memory turned
 * `true` into `trua`), and a kept run is shared by every worktree and box, so it is never kept: the tool runs again.
 */
export const readable = (r: Ran) => Object.entries(r.files).every(([f, text]) => {
  if (!toolRunText(f).endsWith(".json")) return true;
  // The gate judges the file as written: a downstream reader parses the
  // raw bytes, so invisible characters between tokens fail here too.
  try { JSON.parse(text); return true; } catch { return false; }
});

/** Whether a typecheck found no error and wrote the IR. */
const typed = (r: Ran) => r.ok && Object.keys(r.files).length > 0;

/** Dafny's closing line, with the failures it counts beside its errors. */
const DAFNY_SUMMARY = /^Dafny program verifier finished with \d+ verified, \d+ errors?((?:, \d+ [a-z ]+)*)\r?$/m;

/** Whether Dafny refused a file it could not parse or resolve, which it does again for the same file. */
const refused = (r: Ran) => r.status === 2 && /^\d+ (?:resolution\/type|parse) errors? detected in /m.test(toolRunSource(r.out));

/** Whether LemmaScript refused its input, as it does again for the same input: an error of its own, not of the system it runs on. */
const declined = (r: Ran) => r.status === 1 && /^(?:ERROR|WARNING): /m.test(toolRunSource(r.stderr)) && !/\bE[A-Z]{2,}: |could not run `git diff`/.test(toolRunSource(r.stderr));

/**
 * The tools run as actions. Each names its program: Quint and LemmaScript by the bytes of their launchers, every package
 * they load, and the Node and platform that run them; the simulator (simulator.ts), which typechecks, compiles and
 * simulates in workers that Node keeps running on Quint's packages (run.ts, `serve`), by the bytes of the script that
 * runs too, its isolated copy where it has one; Dafny by its installation and the solver it is given. And each says whether a run
 * reached its answer, the only kind remembered: a typecheck that found no error and wrote the IR, a harness compiled
 * to its table, or a simulation that held or broke the invariant and wrote its traces; LemmaScript generating the
 * Dafny, or refusing its input; Dafny refusing a file it cannot parse or resolve, an audit that completed, or a
 * verification that counts no failure but the ones it would count again, obligations not proved or out of resources. A
 * run that ran out of time or memory, failed for want of a file, a process or a program, or was stopped, is tried again.
 */
interface Tool { launcher?: "quint" | "lsc"; script?: string; answered: (args: string[], r: Ran) => boolean }
const TOOLS = {
  quint: {
    launcher: "quint",
    answered: (args: string[], r: Ran) => args[0] === "typecheck" ? typed(r) : completed(r),
  },
  simulator: {
    launcher: "quint",
    script: SIMULATOR,
    answered: (args: string[], r: Ran) => args[0] === "typecheck" ? typed(r) : args[0] === "compile" ? r.ok && Object.hasOwn(r.files, TABLE) : completed(r),
  },
  lsc: {
    launcher: "lsc",
    script: LSC_WORKER,
    answered: (_args: string[], r: Ran) => declined(r) || (r.ok && Object.keys(r.files).some((f) => f.endsWith(".dfy.gen"))),
  },
  dafny: {
    answered: (args: string[], r: Ran) => refused(r) || (args[0] === "audit" ? /Dafny auditor completed/.test(r.out)
      : (r.status === 0 || r.status === 4) && !/timed out|out of memory|solver exception|inconclusive/i.test(r.out)
        && (r.out.match(DAFNY_SUMMARY)?.[1].split(", ").filter(Boolean).every((counted) => counted.endsWith(" out of resource")) ?? false)),
  },
} satisfies Record<string, Tool>;

/**
 * The version of what a kept run of a tool holds: the `Ran` it is kept as, what of a program's output and files makes
 * it (this file and run.ts, `relativeTo`), and which runs reached their answer (`TOOLS`). A run is remembered under it in
 * place of the code of these files, so that a change to the tools that leaves what a run holds as it was runs no
 * verifier again. Raise it with any change to what a kept run holds: the selftest "a run of a tool is remembered under
 * the version of what it holds" records the digest of the code that decides it (cache.ts, `answeringCode`) for this
 * version, and fails on any change to that code until the digest is recorded again.
 */
export const ANSWERS = 2;

/**
 * Run a tool with `args` in `dir`, a directory of the project or an absolute one, made anew with only `files` in it, or
 * say what the same run said before. A run is remembered under the program, the arguments, what decides each file and
 * `ANSWERS`: a change elsewhere in the tools runs the tool again only where it changes what the tool reads, and a file
 * left out of `files` is one the tool cannot find. Only a run that reached its answer
 * is remembered, and not when the program was installed again during the run; a process that outlives a reinstall
 * names the program installed now.
 */
export async function act(memory: Memory, tool: keyof typeof TOOLS, args: string[], dir: string | { tempPrefix: string }, files: Record<string, Input>, options?: ActOptions): Promise<Ran> {
  if (tool === "dafny" && !inSteadyCheck()) return steady(() => act(memory, tool, args, dir, files, options));
  const { launcher, script, answered }: Tool = TOOLS[tool];
  let installed = launcher && installedProgram(memory.root, launcher);
  if (installed && !verifyIsolatedProgram(installed)) {
    installed = recoverIsolatedProgram(memory.root, launcher!, installed);
    if (installed && !verifyIsolatedProgram(installed)) {
      stableInstallation(false);
      throw new InstallationChanged();
    }
  }
  if (launcher && !installed) throw new Error(`${launcher} is not installed; run pnpm install`);
  const exe = installed?.exe ?? dafnyLauncher();
  const activeScript = script && (tool === "lsc" ? installed?.isolated?.script : (installed?.isolated?.script ?? script));
  const since = activeScript && stamp([activeScript]);
  const id = installed ? installed.id && installed.id + (activeScript ? ` ${executableDigest(activeScript, since)}` : "") : await verifierIdentity();
  const evaluates = (tool === "quint" || tool === "simulator") && args[0] === "run";
  const inputs = Object.keys(files).sort();
  const subject = [tool, args[0], ...inputs].join(" ");
  const key = { answers: String(ANSWERS), args: JSON.stringify(args), ...Object.fromEntries(inputs.map((f) => [`input ${f}`, files[f].key])) };
  const at = await entry(memory.root, "action", subject, { program: id, ...key }, evaluates);
  const known = options?.again ? undefined : recall<Ran>(memory, at);
  if (known) return known;
  const temporary = typeof dir !== "string";
  const where = temporary ? fs.mkdtempSync(path.join(os.tmpdir(), dir.tempPrefix)) : path.resolve(memory.root, dir);
  try {
    let sharedDir: string | undefined;
    if (!temporary) {
      fs.rmSync(where, { recursive: true, force: true });
      fs.mkdirSync(where, { recursive: true });
      const simRoot = path.resolve(memory.root, "gen", "traces");
      const proofRoot = path.resolve(memory.root, "gen", "proof");
      if (where.startsWith(simRoot + path.sep)) sharedDir = path.join(simRoot, ".shared");
      else if (where.startsWith(proofRoot + path.sep)) sharedDir = path.join(proofRoot, ".shared");
    }
    for (const [f, input] of Object.entries(files)) {
      const target = path.join(where, f);
      if (input.binaryFrom) {
        try {
          fs.linkSync(input.binaryFrom, target);
        } catch {
          try {
            fs.copyFileSync(input.binaryFrom, target, fs.constants.COPYFILE_FICLONE);
          } catch {
            fs.copyFileSync(input.binaryFrom, target);
          }
        }
      } else if (sharedDir && (input.sharedKey !== undefined || f === TABLE || f.endsWith(".dfy") || input.text.length >= SHARED_THRESHOLD)) {
        writeSharedInput(sharedDir, target, input);
      } else {
        fs.writeFileSync(target, input.text);
      }
    }
    const began = performance.now();
    const isolated = installed?.isolated;
    const selected = activeScript ?? isolated?.entry;
    const env = isolated ? isolatedEnv() : undefined;
    const priority = tool === "quint" || tool === "simulator" ? 0 : 2;
    const flags = isolated ? ["--no-global-search-paths"] : [];
    const maxCores = tool === "dafny" && args[0] === "verify" ? Math.max(1, options?.maxCores ?? 1) : 1;
    const coresIdx = maxCores > 1 ? args.indexOf("--cores") : -1;
    const execArgs = selected
      ? [...flags, selected, ...args]
      : coresIdx >= 0
        ? (granted: number) => granted > 1 ? args.with(coresIdx + 1, String(granted)) : args
        : args;
    const memKey = programKey(tool, args[0] ?? "", memory.root);
    const r = await (activeScript ? serve(isolated ?? installed!, activeScript, flags, env, { cwd: where, args }, memory.actionSignal, priority, since || undefined, memKey)
      : exec(selected ? process.execPath : exe, execArgs, where, env, undefined, memory.actionSignal, priority, { global: true, slots: maxCores, memoryKey: memKey }))
      .catch((e: Error) => { throw new Error(`${tool} could not be run (${exe}): ${e.message}; ${tool === "dafny" ? NEEDS_DAFNY : "run pnpm install"}`); });
    const written = fs.readdirSync(where, { withFileTypes: true }).filter((f) => f.isFile() && !Object.hasOwn(files, f.name)).map((f) => f.name).sort();
    const said = (text: string) => relativeTo(memory.root, text);
    const ran: Ran = { ok: r.status === 0 && !r.stopped, status: r.status, out: said(`${r.stdout}${r.stderr}${r.stopped ? `\n${r.stopped}\n` : ""}`), stderr: said(r.stderr), stopped: r.stopped,
      files: Object.fromEntries(written.map((f) => [f, fs.readFileSync(path.join(where, f), "utf8")])) };
    if (!ran.stopped && answered(args, ran) && readable(ran)) {
      if (installed) {
        if (stableInstallation(!activeScript || stamp([activeScript]) === since)) store(memory, at, ran, { program: installed, began });
      } else store(memory, at, ran, "dafny");
    }
    return ran;
  } finally {
    if (temporary) fs.rmSync(where, { recursive: true, force: true });
  }
}
