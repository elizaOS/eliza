// Native Quint guard & invariant mutation checker: drops each top-level `and` conjunct
// in `can*` guards (and `always*` invariants) one at a time, reporting which conjuncts
// are load-bearing (`killed`) vs potentially redundant (`survived`).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, type Input } from "./action.ts";
import type { Memory } from "./cache.ts";
import { compileScratchSpecs, copyLocalImports } from "./compare.ts";
import { loadConfig } from "./config.ts";
import { emitDafnyBundle, escapeDafny } from "./gen/dafny.ts";
import { generated } from "./units.ts";
import type { Json } from "./gen/types.ts";
import { codeOf, isStd, modules, type Spec } from "./parse.ts";
import { LIB_FILE, prove, type Unit } from "./prove.ts";
import { harnessFiles, simulate } from "./simulate.ts";
import { allDone, findCodeBraceBlockEnd } from "./util.ts";

export interface MutateOptions {
  cwd?: string;
  /** Max simulation traces per mutant (default: 2000). */
  samples?: number;
  /** Max steps per trace (default: 20). */
  steps?: number;
  /** Also check `always*` invariants for redundant conjuncts via Dafny (default: true). */
  checkInvariants?: boolean;
  /** Max parallel mutation checks (default: available CPU parallelism capped at 4). */
  concurrency?: number;
}

export interface MutantOutcome {
  readonly def: string;
  readonly kind: "guard" | "invariant";
  readonly conjunctIndex: number;
  readonly expr: string;
  readonly status: "killed" | "survived";
  readonly hint?: string;
}

export interface MutateResult {
  readonly spec: string;
  readonly total: number;
  readonly killed: number;
  readonly survived: number;
  readonly mutants: readonly MutantOutcome[];
}

function extractDafnyBoolFn(dfy: string, fnName: string): { source: string; paramDecl: string; paramNames: string[] } | undefined {
  const lines = dfy.split("\n");
  const headerRe = new RegExp(`^(?:function|predicate)\\s+${fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\(([^)]*)\\)(?::\\s*bool)?\\s*$`);
  for (let i = 0; i < lines.length; i += 1) {
    const match = headerRe.exec(lines[i]!.trim());
    if (!match) continue;
    const endLine = findCodeBraceBlockEnd(lines, i, ".dfy");
    const source = lines.slice(i, endLine).join("\n");
    const paramDecl = match[1]!.trim();
    const paramNames = paramDecl
      ? paramDecl.split(",").map((part) => part.split(":")[0]!.trim()).filter(Boolean)
      : [];
    return { source, paramDecl, paramNames };
  }
  return undefined;
}

function stripDafnyEnsuresLemmas(dfy: string): string {
  const lines = dfy.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*lemma\s+\w+_ensures\b/.test(lines[i]!)) {
      const endLine = findCodeBraceBlockEnd(lines, i, ".dfy");
      i = Math.max(i, endLine - 1);
      continue;
    }
    kept.push(lines[i]!);
  }
  return kept.join("\n");
}

interface ConjunctSpan {
  start: number;
  end: number;
  text: string;
}

function flatAnd(e: Json): Json[] {
  let cur = e;
  while (cur?.kind === "let") cur = cur.expr;
  if (cur?.kind === "app" && cur.opcode === "and") return cur.args.flatMap(flatAnd);
  return cur ? [cur] : [];
}

/** Skip strings and line comments while tracking bracket depth to split top-level expressions in `.qnt`. */
function scanNext(src: string, i: number): number {
  const ch = src[i];
  if (ch === "/" && src[i + 1] === "/") {
    const nl = src.indexOf("\n", i + 2);
    return nl < 0 ? src.length : nl;
  }
  if (ch === '"') {
    for (let j = i + 1; j < src.length; j++) {
      if (src[j] === "\\") { j++; continue; }
      if (src[j] === '"') return j + 1;
    }
    return src.length;
  }
  return i + 1;
}

function findDefBodySpan(qnt: string, defName: string): { start: number; end: number } | undefined {
  const re = new RegExp(`^([ \\t]*)pure\\s+def\\s+${defName}\\b`, "m");
  const m = re.exec(qnt);
  if (!m) return undefined;
  let i = m.index + m[0].length;
  let depth = 0;
  let eqPos = -1;
  while (i < qnt.length) {
    const next = scanNext(qnt, i);
    if (next > i + 1) { i = next; continue; }
    const ch = qnt[i];
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === "=" && qnt[i + 1] !== "=" && qnt[i - 1] !== "!" && qnt[i - 1] !== "<" && qnt[i - 1] !== ">") {
      eqPos = i;
      break;
    }
    i++;
  }
  if (eqPos < 0) return undefined;
  const bodyStart = eqPos + 1;
  let end = qnt.length;
  let cur = bodyStart;
  depth = 0;
  while (cur < qnt.length) {
    const next = scanNext(qnt, cur);
    if (next > cur + 1) { cur = next; continue; }
    const ch = qnt[cur];
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) {
      if (depth === 0) { end = cur; break; }
      depth--;
    } else if (depth === 0 && ch === "\n") {
      const rest = qnt.slice(cur + 1);
      if (/^[ \t]*(?:pure\s+(?:def|val)|type\s|import\s|const\s|\})/.test(rest)) {
        end = cur;
        break;
      }
    }
    cur++;
  }
  return { start: bodyStart, end };
}

function trimSpan(src: string, start: number, end: number): ConjunctSpan {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(src[s])) s++;
  while (e > s && /\s/.test(src[e - 1])) e--;
  // Strip outer matching parens or leading `val ...` handled separately.
  return { start: s, end: e, text: src.slice(s, e) };
}

function enclosesWholeSpan(qnt: string, start: number, end: number): boolean {
  let depth = 0;
  for (let i = start; i < end - 1; i++) {
    const next = scanNext(qnt, i);
    if (next > i + 1) { i = next - 1; continue; }
    if ("([{".includes(qnt[i])) depth++;
    else if (")]}".includes(qnt[i])) depth--;
    if (depth === 0) return false;
  }
  return true;
}

function splitTopLevelSpans(
  qnt: string,
  start: number,
  end: number,
  matchSeparator: (i: number) => number,
): ConjunctSpan[] {
  const parts: ConjunctSpan[] = [];
  let partStart = start;
  let depth = 0;
  for (let i = start; i < end; i++) {
    const next = scanNext(qnt, i);
    if (next > i + 1) { i = next - 1; continue; }
    const ch = qnt[i];
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (depth === 0) {
      const sepLen = matchSeparator(i);
      if (sepLen > 0) {
        const piece = trimSpan(qnt, partStart, i);
        if (piece.text) parts.push(piece);
        partStart = i + sepLen;
        i += sepLen - 1;
      }
    }
  }
  const last = trimSpan(qnt, partStart, end);
  if (last.text) parts.push(last);
  return parts;
}

/** Extract top-level `and` conjunct spans from a Quint definition body (`a and b` or `and { a, b }`). */
function extractConjunctSpans(qnt: string, span: { start: number; end: number }): ConjunctSpan[] {
  let { start, end } = trimSpan(qnt, span.start, span.end);
  if (qnt[start] === "{" && qnt[end - 1] === "}" && enclosesWholeSpan(qnt, start, end)) {
    ({ start, end } = trimSpan(qnt, start + 1, end - 1));
  }
  while (start < end && /^val\s+\w+\s*=/.test(qnt.slice(start, end))) {
    const nl = qnt.indexOf("\n", start);
    if (nl < 0 || nl >= end) break;
    ({ start, end } = trimSpan(qnt, nl + 1, end));
  }
  while (qnt[start] === "(" && qnt[end - 1] === ")" && enclosesWholeSpan(qnt, start, end)) {
    ({ start, end } = trimSpan(qnt, start + 1, end - 1));
  }

  // Form 1: `and { c0, c1, ... }`
  const andBlock = /^and\s*\{/.exec(qnt.slice(start, end));
  if (andBlock && qnt[end - 1] === "}") {
    return splitTopLevelSpans(qnt, start + andBlock[0].length, end - 1, (i) => (qnt[i] === "," ? 1 : 0));
  }

  // Form 2: `c0 and c1 and ...`
  return splitTopLevelSpans(qnt, start, end, (i) => (
    qnt.startsWith("and", i)
    && (i === start || !/\w/.test(qnt[i - 1]))
    && (i + 3 >= end || !/\w/.test(qnt[i + 3]))
      ? 3
      : 0
  ));
}

async function runWithConcurrency<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  };
  const n = Math.max(1, Math.min(limit, items.length));
  await allDone(Array.from({ length: n }, () => run()));
  return results;
}

function relativeWithin(parentDir: string, childFile: string): string | undefined {
  const rel = path.relative(parentDir, childFile);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join("/");
}

function resolveScratchRelPath(resolvedSpec: string, cwd: string, specText: string): string {
  let configuredSpecDir = "spec";
  try {
    configuredSpecDir = loadConfig(cwd).spec.dir;
  } catch { /* fallback to default "spec" */ }
  const fromCwdSpec = relativeWithin(path.resolve(cwd, configuredSpecDir), resolvedSpec);
  if (fromCwdSpec) return fromCwdSpec;

  for (let cur = path.dirname(resolvedSpec); ; cur = path.dirname(cur)) {
    if (path.basename(cur) === "spec") {
      const rel = relativeWithin(cur, resolvedSpec);
      if (rel) return rel;
    }
    if (fs.existsSync(path.join(cur, "vibestack.json"))) {
      let ancestorSpecDir = "spec";
      try {
        ancestorSpecDir = loadConfig(cur).spec.dir;
      } catch { /* ignore */ }
      const rel = relativeWithin(path.resolve(cur, ancestorSpecDir), resolvedSpec);
      if (rel) return rel;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
  }

  let maxParentDepth = 0;
  for (const m of specText.matchAll(/\bimport\s+[\w.*]+(?:\s+as\s+\w+)?\s+from\s+"([^"]+)"/g)) {
    const target = m[1];
    if (isStd(target) || target.startsWith("std/")) continue;
    let depth = 0;
    for (const seg of target.split("/")) {
      if (seg === "..") depth++;
      else if (seg !== ".") break;
    }
    if (depth > maxParentDepth) maxParentDepth = depth;
  }
  return `${"sub/".repeat(maxParentDepth)}${path.basename(resolvedSpec)}`;
}

/** Positive whole-number budget, otherwise the documented default. A NaN/Infinity from a `Number(...)` CLI parse must not flow into the simulation as a non-finite sample/step count. */
export function mutateBudget(samples: number | undefined, steps: number | undefined): { samples: number; steps: number } {
  const budget = (value: number | undefined, fallback: number) =>
    value !== undefined && Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;
  return { samples: budget(samples, 2000), steps: budget(steps, 20) };
}

export async function mutateSpec(specPath: string, opts: MutateOptions = {}): Promise<MutateResult> {
  const cwd = opts.cwd ?? process.cwd();
  const { samples, steps } = mutateBudget(opts.samples, opts.steps);
  const checkInvariants = opts.checkInvariants ?? true;
  const concurrency = opts.concurrency ?? Math.min(4, os.availableParallelism());

  const resolved = path.resolve(cwd, specPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`spec not found: ${specPath}`);
  }
  const specText = fs.readFileSync(resolved, "utf8");

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-mutate-"));
  try {
    const specDir = path.join(scratch, "spec");
    fs.mkdirSync(specDir, { recursive: true });
    const relInsideSpec = resolveScratchRelPath(resolved, cwd, specText);
    const relFile = `spec/${relInsideSpec}`;
    const destFile = path.join(scratch, relFile);
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    fs.writeFileSync(destFile, specText);
    copyLocalImports(specText, path.dirname(resolved), path.dirname(destFile), new Set([resolved]), specDir);

    const { specs, models } = await compileScratchSpecs(scratch);

    const spec = specs.find((s) => s.file === relFile)!;
    const model = models.get(spec.name)!;
    const targets: { def: string; kind: "guard" | "invariant"; spans: ConjunctSpan[] }[] = [];

    const collectTarget = (defName: string, kind: "guard" | "invariant") => {
      const irDef = model.ir.funs.find((f) => f.name === defName);
      if (!irDef) return;
      const irConjuncts = flatAnd(irDef.expr.expr);
      if (irConjuncts.length < 2) return;
      const bodySpan = findDefBodySpan(spec.qnt, defName);
      if (!bodySpan) return;
      const spans = extractConjunctSpans(spec.qnt, bodySpan);
      if (spans.length < 2) return;
      targets.push({ def: defName, kind, spans });
    };

    const guardNames = [...new Set(model.transitions.flatMap((t) => (t.guard ? [t.guard] : [])))];
    for (const g of guardNames) collectTarget(g, "guard");
    if (checkInvariants) {
      for (const a of model.always) collectTarget(a, "invariant");
      for (const s of model.steps) collectTarget(s.name, "invariant");
    }

    interface MutantJob {
      def: string;
      kind: "guard" | "invariant";
      conjunctIndex: number;
      span: ConjunctSpan;
    }
    const jobs: MutantJob[] = targets.flatMap((t) =>
      t.spans.map((span, conjunctIndex) => ({ def: t.def, kind: t.kind, conjunctIndex, span })),
    );

    const baseFiles = harnessFiles(spec, specs, model);
    const lib = fs.readFileSync(LIB_FILE, "utf8");

    const outcomes = await runWithConcurrency(jobs, concurrency, async (job): Promise<MutantOutcome> => {
      const mutatedQnt = `${spec.qnt.slice(0, job.span.start)}true${spec.qnt.slice(job.span.end)}`;
      const jobRoot = path.join(scratch, `job-${job.kind}-${job.def}-${job.conjunctIndex}`);
      fs.mkdirSync(jobRoot, { recursive: true });
      const jobMemory: Memory = { root: jobRoot, fresh: true, used: new Set() };

      if (job.kind === "guard") {
        const files: Record<string, Input> = {
          ...baseFiles,
          [`${spec.name}.qnt`]: { text: mutatedQnt, key: codeOf(mutatedQnt) },
        };
        const sim = await simulate({ memory: jobMemory, model, files }, "inv", 1, samples, "step", false, steps);
        if (sim.broken) {
          return { def: job.def, kind: job.kind, conjunctIndex: job.conjunctIndex, expr: job.span.text, status: "killed" };
        }
        return {
          def: job.def,
          kind: job.kind,
          conjunctIndex: job.conjunctIndex,
          expr: job.span.text,
          status: "survived",
          hint: "conjunct may be redundant, or a safety rule/sample value is missing",
        };
      }

      // Invariant mutant: check whether dropping conjunct c_i still implies c_i (redundant)
      // via direct Dafny: if `mutated_always(s) ==> orig_always(s)` is provable, c_i is redundant (survived).
      const mutatedSpec: Spec = { ...spec, qnt: mutatedQnt, code: codeOf(mutatedQnt) };
      const mutInputs = modules(mutatedSpec, specs);
      const tc = await act(
        jobMemory,
        "simulator",
        ["typecheck", "--out", "ir.json", `${spec.name}.qnt`],
        { tempPrefix: "vibestack-mutate-tc-" },
        mutInputs,
      );
      if (!tc.ok || !tc.files["ir.json"]) {
        return { def: job.def, kind: job.kind, conjunctIndex: job.conjunctIndex, expr: job.span.text, status: "killed" };
      }
      const mutIr = JSON.parse(tc.files["ir.json"]);
      const mutModels = new Map(models);
      const mutModel = generated(scratch, mutatedSpec, mutIr, mutModels, new Map());
      const depModels = model.imports.map((d) => models.get(d)!).filter(Boolean);
      const origBundle = emitDafnyBundle(depModels, model);
      const mutBundle = emitDafnyBundle(depModels, mutModel);
      const escapedDef = escapeDafny(job.def);
      const mutFnParsed = extractDafnyBoolFn(mutBundle.dfy, escapedDef);
      if (!mutFnParsed) {
        return { def: job.def, kind: job.kind, conjunctIndex: job.conjunctIndex, expr: job.span.text, status: "killed" };
      }
      const mutFn = mutFnParsed.source.replace(
        new RegExp(`^((?:function|predicate)\\s+)${escapedDef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\(`),
        `$1mutate_check_${escapedDef}(`,
      );
      const { paramDecl, paramNames } = mutFnParsed;
      const paramArgs = paramNames.join(", ");
      const strippedOrig = stripDafnyEnsuresLemmas(origBundle.dfy);
      const redundancyDfy = [
        strippedOrig.trimEnd(),
        "",
        mutFn,
        "",
        `lemma mutate_redundant_ensures(${paramDecl})`,
        `  ensures (mutate_check_${escapedDef}(${paramArgs}) ==> ${escapedDef}(${paramArgs}))`,
        `{`,
        `}`,
        "",
      ].join("\n");
      const unit: Unit = {
        unit: `mutate_${job.def}_${job.conjunctIndex}.ts`,
        backend: "direct-dafny",
        dfy: redundancyDfy,
        importedDfy: "",
        prelude: origBundle.prelude,
        text: "",
        meaning: redundancyDfy,
        src: false,
        proofFile: "",
        imports: { text: "", lemmas: [] },
        rests: [],
        externs: model.opaques.map((o) => o.name),
        assumed: model.opaques.flatMap((o) => o.laws.map((l) => l.name)),
      };
      const proved = await prove(jobMemory, unit, { lib, axioms: [] });
      const redundant = typeof proved === "object" && "errors" in proved && proved.errors.length === 0 && proved.unproved.length === 0;
      return redundant
        ? {
            def: job.def,
            kind: job.kind,
            conjunctIndex: job.conjunctIndex,
            expr: job.span.text,
            status: "survived",
            hint: "invariant conjunct is implied by the remaining conjuncts and may be redundant",
          }
        : { def: job.def, kind: job.kind, conjunctIndex: job.conjunctIndex, expr: job.span.text, status: "killed" };
    });

    const killed = outcomes.filter((m) => m.status === "killed").length;
    const survived = outcomes.length - killed;
    return { spec: specPath, total: outcomes.length, killed, survived, mutants: outcomes };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export async function runMutateCommand(args: string[], cwd = process.cwd()): Promise<number> {
  const json = args.includes("--json");
  const noInvariants = args.includes("--no-invariants");
  let samples: number | undefined;
  let steps: number | undefined;
  let concurrency: number | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json" || arg === "--no-invariants") continue;
    if (arg === "--samples" && i + 1 < args.length) { samples = Number(args[++i]); continue; }
    if (arg.startsWith("--samples=")) { samples = Number(arg.slice("--samples=".length)); continue; }
    if (arg === "--steps" && i + 1 < args.length) { steps = Number(args[++i]); continue; }
    if (arg.startsWith("--steps=")) { steps = Number(arg.slice("--steps=".length)); continue; }
    if (arg === "--concurrency" && i + 1 < args.length) { concurrency = Number(args[++i]); continue; }
    if (arg.startsWith("--concurrency=")) { concurrency = Number(arg.slice("--concurrency=".length)); continue; }
    if (arg.startsWith("-")) throw new Error(`unknown option for mutate: ${arg}`);
    positional.push(arg);
  }
  if (positional.length !== 1) {
    throw new Error("usage: vibestack mutate <spec> [--samples <n>] [--steps <n>] [--concurrency <n>] [--no-invariants] [--json]");
  }
  const res = await mutateSpec(positional[0], { cwd, samples, steps, concurrency, checkInvariants: !noInvariants });
  if (json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`${res.survived === 0 ? "✓" : "!"} mutate ${res.spec}: ${res.killed}/${res.total} killed, ${res.survived} survived`);
    for (const m of res.mutants) {
      if (m.status === "survived") {
        console.log(`  survived: ${m.def}[${m.conjunctIndex}] \`${m.expr}\` — ${m.hint ?? ""}`);
      }
    }
  }
  return res.survived === 0 ? 0 : 1;
}
