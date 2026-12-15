// Native Quint guard & invariant mutation checker: drops each top-level `and` conjunct
// in `can*` guards (and `always*` invariants) one at a time, reporting which conjuncts
// are load-bearing (`killed`) vs potentially redundant (`survived`).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, type Input } from "./action.ts";
import type { Memory } from "./cache.ts";
import { compileScratchSpecs, copyLocalImports } from "./compare.ts";
import { emitDafnyBundle, escapeDafny } from "./gen/dafny.ts";
import { generated } from "./units.ts";
import type { Json } from "./gen/types.ts";
import { codeOf, modules, type Spec } from "./parse.ts";
import { LIB_FILE, prove, type Unit } from "./prove.ts";
import { harnessFiles, simulate } from "./simulate.ts";
import { allDone } from "./util.ts";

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

export function boundedConcurrencyLimit(limit: number, itemCount: number): number {
  const cap = Math.max(1, Math.floor(itemCount));
  return !Number.isFinite(limit) ? Math.min(4, cap) : Math.max(1, Math.min(cap, Math.floor(limit)));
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
  const n = boundedConcurrencyLimit(limit, items.length);
  await allDone(Array.from({ length: n }, () => run()));
  return results;
}

export async function mutateSpec(specPath: string, opts: MutateOptions = {}): Promise<MutateResult> {
  const cwd = opts.cwd ?? process.cwd();
  const samples = opts.samples ?? 2000;
  const steps = opts.steps ?? 20;
  const checkInvariants = opts.checkInvariants ?? true;
  const concurrency = opts.concurrency ?? Math.min(4, os.availableParallelism());

  const resolved = path.resolve(cwd, specPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`spec not found: ${specPath}`);
  }
  const specText = fs.readFileSync(resolved, "utf8");
  const baseName = path.basename(resolved, ".md");

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-mutate-"));
  try {
    const specDir = path.join(scratch, "spec");
    fs.mkdirSync(specDir, { recursive: true });
    copyLocalImports(specText, path.dirname(resolved), specDir);
    const relFile = `spec/${baseName}.md`;
    fs.writeFileSync(path.join(scratch, relFile), specText);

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
      const mutFnMatch = mutBundle.dfy.match(new RegExp(`^function ${escapeDafny(job.def)}\\(([^)]*)\\): bool\\n\\{[\\s\\S]*?\\n\\}`, "m"));
      if (!mutFnMatch) {
        return { def: job.def, kind: job.kind, conjunctIndex: job.conjunctIndex, expr: job.span.text, status: "killed" };
      }
      const mutFn = mutFnMatch[0].replace(`function ${escapeDafny(job.def)}(`, `function mutate_check_${escapeDafny(job.def)}(`);
      const paramDecl = mutFnMatch[1];
      const paramName = paramDecl.split(":")[0].trim();
      // Keep only declarations without original _ensures obligations so Dafny checks ONLY the redundancy lemma.
      const strippedOrig = origBundle.dfy.replace(/^lemma \w+_ensures\([\s\S]*?\n\{\n\}\n?/gm, "");
      const redundancyDfy = [
        strippedOrig.trimEnd(),
        "",
        mutFn,
        "",
        `lemma mutate_redundant_ensures(${paramDecl})`,
        `  ensures (mutate_check_${escapeDafny(job.def)}(${paramName}) ==> ${escapeDafny(job.def)}(${paramName}))`,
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
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json" || arg === "--no-invariants") continue;
    if (arg === "--samples" && i + 1 < args.length) { samples = Number(args[++i]); continue; }
    if (arg.startsWith("--samples=")) { samples = Number(arg.slice("--samples=".length)); continue; }
    if (arg.startsWith("-")) throw new Error(`unknown option for mutate: ${arg}`);
    positional.push(arg);
  }
  if (positional.length !== 1) {
    throw new Error("usage: vibestack mutate <spec> [--samples <n>] [--no-invariants] [--json]");
  }
  const res = await mutateSpec(positional[0], { cwd, samples, checkInvariants: !noInvariants });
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
