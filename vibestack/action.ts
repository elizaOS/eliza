import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { entry, executableDigest, installedProgram, inSteadyCheck, recall, recoverIsolatedProgram, stableInstallation, store, steady, dafnyLauncher, verifierIdentity, verifyIsolatedProgram, type Memory } from "./cache.ts";
import { InstallationChanged } from "./installed.ts";
import { NEEDS_DAFNY, exec, relativeTo, serve, stamp } from "./run.ts";

const SIMULATOR = path.join(import.meta.dirname, `simulator${path.extname(import.meta.filename)}`);
const TABLE = "table.json";

/** A file a tool reads: its text, and what of the text decides the run, which is what the run is remembered under. */
export interface Input { text: string; key: string }

/** What a run of a tool said: its exit status, all it wrote to the terminal, and every file it wrote beside its inputs. */
export interface Ran { ok: boolean; status: number; out: string; stderr: string; stopped?: string; files: Record<string, string> }

/** Whether Quint ended a simulation by finding a state that breaks the invariant: its last word, never its output. */
export const violated = (r: Pick<Ran, "status" | "stderr">) => r.status === 1 && /(?:^|\n)error: Invariant violated$/.test(r.stderr.trimEnd());

/** Whether a simulation reached its answer: the invariant held or broke, and its traces are written. */
export const completed = (r: Ran) => (r.ok || violated(r)) && Object.keys(r.files).some((f) => f.endsWith(".itf.json"));

/** Whether a typecheck found no error and wrote the IR. */
const typed = (r: Ran) => r.ok && Object.keys(r.files).length > 0;

/** Dafny's closing line, with the failures it counts beside its errors. */
const DAFNY_SUMMARY = /^Dafny program verifier finished with \d+ verified, \d+ errors?((?:, \d+ [a-z ]+)*)$/m;

/** Whether Dafny refused a file it could not parse or resolve, which it does again for the same file. */
const refused = (r: Ran) => r.status === 2 && /^\d+ (?:resolution\/type|parse) errors? detected in /m.test(r.out);

/** Whether LemmaScript refused its input, as it does again for the same input: an error of its own, not of the system it runs on. */
const declined = (r: Ran) => r.status === 1 && /^(?:ERROR|WARNING): /m.test(r.stderr) && !/\bE[A-Z]{2,}: |could not run `git diff`/.test(r.stderr);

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
export const ANSWERS = 1;

/**
 * Run a tool with `args` in `dir`, a directory of the project or an absolute one, made anew with only `files` in it, or
 * say what the same run said before. A run is remembered under the program, the arguments, what decides each file and
 * `ANSWERS`: a change elsewhere in the tools runs the tool again only where it changes what the tool reads, and a file
 * left out of `files` is one the tool cannot find. Only a run that reached its answer
 * is remembered, and not when the program was installed again during the run; a process that outlives a reinstall
 * names the program installed now.
 */
export async function act(memory: Memory, tool: keyof typeof TOOLS, args: string[], dir: string | { tempPrefix: string }, files: Record<string, Input>): Promise<Ran> {
  if (tool === "dafny" && !inSteadyCheck()) return steady(() => act(memory, tool, args, dir, files));
  const { launcher, script, answered }: Tool = TOOLS[tool];
  let installed = launcher && installedProgram(memory.root, launcher);
  if (launcher && !installed) throw new Error(`${launcher} is not installed; run pnpm install`);
  const exe = installed?.exe ?? dafnyLauncher();
  const scriptOf = (program: typeof installed) => script && (program?.isolated?.script ?? script);
  const idOf = (program: NonNullable<typeof installed>) => program.id && program.id + (script ? ` ${executableDigest(scriptOf(program)!)}` : "");
  const since = script && stamp([scriptOf(installed)!]);
  const id = installed ? idOf(installed) : await verifierIdentity();
  const evaluates = (tool === "quint" || tool === "simulator") && args[0] === "run";
  const inputs = Object.keys(files).sort();
  const subject = [tool, args[0], ...inputs].join(" ");
  const key = { answers: String(ANSWERS), args: JSON.stringify(args), ...Object.fromEntries(inputs.map((f) => [`input ${f}`, files[f].key])) };
  let at = await entry(memory.root, "action", subject, { program: id, ...key }, evaluates);
  const known = recall<Ran>(memory, at);
  if (known) return known;
  if (installed && !verifyIsolatedProgram(installed)) {
    installed = recoverIsolatedProgram(memory.root, launcher!, installed);
    if (!installed) throw new Error(`${launcher} is not installed; run pnpm install`);
    if (!verifyIsolatedProgram(installed)) {
      stableInstallation(false);
      throw new InstallationChanged();
    }
    const recoveredId = idOf(installed);
    if (recoveredId !== id) at = await entry(memory.root, "action", subject, { program: recoveredId, ...key }, evaluates);
  }
  const temporary = typeof dir !== "string";
  const where = temporary ? fs.mkdtempSync(path.join(os.tmpdir(), dir.tempPrefix)) : path.resolve(memory.root, dir);
  try {
    if (!temporary) {
      fs.rmSync(where, { recursive: true, force: true });
      fs.mkdirSync(where, { recursive: true });
    }
    for (const [f, { text }] of Object.entries(files)) fs.writeFileSync(path.join(where, f), text);
    const began = performance.now();
    const isolated = installed?.isolated;
    const selected = script ? scriptOf(installed) : isolated?.entry;
    const env = isolated ? { ...process.env, NODE_PATH: undefined, NODE_OPTIONS: undefined, NODE_PRESERVE_SYMLINKS: undefined, NODE_PRESERVE_SYMLINKS_MAIN: undefined } : undefined;
    const priority = tool === "quint" || tool === "simulator" ? 0 : 2;
    const flags = isolated ? ["--no-global-search-paths"] : [];
    const r = await (script ? serve(isolated ?? installed!, selected!, flags, env, { cwd: where, args }, memory.actionSignal, priority)
      : exec(selected ? process.execPath : exe, selected ? [...flags, selected, ...args] : args, where, env, undefined, memory.actionSignal, priority))
      .catch((e: Error) => { throw new Error(`${tool} could not be run (${exe}): ${e.message}; ${tool === "dafny" ? NEEDS_DAFNY : "run pnpm install"}`); });
    const written = fs.readdirSync(where, { withFileTypes: true }).filter((f) => f.isFile() && !Object.hasOwn(files, f.name)).map((f) => f.name).sort();
    const said = (text: string) => relativeTo(memory.root, text);
    const ran: Ran = { ok: r.status === 0 && !r.stopped, status: r.status, out: said(`${r.stdout}${r.stderr}${r.stopped ? `\n${r.stopped}\n` : ""}`), stderr: said(r.stderr), stopped: r.stopped,
      files: Object.fromEntries(written.map((f) => [f, fs.readFileSync(path.join(where, f), "utf8")])) };
    if (!ran.stopped && answered(args, ran)) {
      if (installed) {
        if (stableInstallation(!script || stamp([selected!]) === since)) store(memory, at, ran, { program: installed, began });
      } else store(memory, at, ran, "dafny");
    }
    return ran;
  } finally {
    if (temporary) fs.rmSync(where, { recursive: true, force: true });
  }
}
