import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Model } from "./gen.ts";
import { SENDER } from "./gen/classify.ts";
import { act, completed, violated, type Input } from "./action.ts";
import { entry, evaluatorForCheck, remembered, type Memory } from "./cache.ts";
import { InstallationChanged } from "./installed.ts";
import { conformanceFound, type Simulated } from "./conform.ts";
import { positiveGuardEvaluation, positiveGuardProbe, refusalEvaluation, refusalFile, simulated, witnessAction, witnessFile } from "./gen/harness.ts";
import { codeOf, modules, type Rule, type Spec } from "./parse.ts";
import type { Result } from "./pipeline.ts";
import { TABLE, compiledAs } from "./simulator.ts";
import { decodeCachedValue, encodeCachedValue } from "./trace-values.ts";
import { allDone, digest, indent, SIMULATIONS, writeWhole } from "./util.ts";

const SAMPLES = 10000;
const WITNESS_SAMPLES = 20 * SAMPLES;
const WITNESS_PREFLIGHT_SAMPLES = 32;
const COMPARED_SAMPLES = 2000;
const REFUSAL_GUIDE_STEPS = 2;
const REPLAYED = 200;
/** Traces of the first simulation kept, for a spec with `leadsTo` rules, to look for runs that break one (`lasso`). */
const LASSO_TRACES = 2000;
const STEPS = 20; // events per trace
const DEPTHS = [STEPS, 2 * STEPS, 5 * STEPS];

export interface Step {
  event?: { type: string };
  law?: { name: string; args: Record<string, unknown> };
  /** A definition the simulator evaluated: what was picked for its sampled parameters, and what Quint got. */
  evaluated?: { name: string; picks: Record<string, unknown>; result: unknown };
  state?: unknown;
  /** What the event output, in a spec whose transitions may output (gen/classify.ts, `Roles.output`). */
  out?: unknown[];
  /** Whether the last step refined the machine the spec refines (SPEC.md, "Refinement"). */
  refined?: boolean;
  lawsHold?: boolean;
  /** The fair events this state allows, if the spec declares any. */
  fair?: string[];
  /** On a trace's first step: the table it chose for each opaque function, as rows of arguments and result, and the result for anything else. */
  tables?: Record<string, { rows: [unknown[], unknown][]; otherwise: unknown }>;
}

interface ModelLookup {
  transitions: Map<string, Model["transitions"][number]>;
  evals: Map<string, Model["evals"][number]>;
  evalsByName: Map<string, Model["evals"][number]>;
  refusalEvals: Map<string, Model["evals"][number]>;
  laws: Map<string, Model["laws"][number]>;
}
// eslint-disable-next-line no-control-regex
export function traceActionText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function traceActionSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const traceActionValueIdFields = new Set(["name", "type", "kind", "source"])
const traceActionValueSourceFields = new Set([])
export function traceActionValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (traceActionValueIdFields.has(field)) return traceActionText(value)
    if (traceActionValueSourceFields.has(field)) return traceActionSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(traceActionValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = traceActionText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (traceActionValueIdFields.has(field) || traceActionValueSourceFields.has(field)) ? field : clean
      const cleaned = traceActionValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function traceActionName(value: unknown): string {
  return typeof value === "string" ? traceActionText(value) : ""
}

const modelLookups = new WeakMap<Model, ModelLookup>();
function lookupFor(model: Model): ModelLookup {
  let found = modelLookups.get(model);
  if (!found) {
    const transitions = new Map(model.transitions.map((t) => [traceActionText(t.name), t]));
    const evals = new Map<string, Model["evals"][number]>();
    const evalsByName = new Map<string, Model["evals"][number]>();
    const refusalEvals = new Map<string, Model["evals"][number]>();
    for (const v of model.evals) {
      evals.set(`eval_${traceActionText(v.name)}`, v);
      evals.set(positiveGuardEvaluation(v.name), v);
      evalsByName.set(traceActionText(v.name), v);
      refusalEvals.set(refusalEvaluation(v.name), v);
    }
    const laws = new Map(model.laws.map((l) => [traceActionText(l.name), l]));
    modelLookups.set(model, found = { transitions, evals, evalsByName, refusalEvals, laws });
  }
  return found;
}

const stringify = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

/** A simulated trace; with opaque functions, from the step that settled their tables (gen/harness.ts), and empty if none did. */
function readTraceObject(parsed: { states: any[] }, model: Model, witness: boolean, refusal: boolean): Step[] {
  const states = parsed.states.filter((st: any) => !model.opaques.length || st.settled);
  const { transitions, evals, refusalEvals, laws } = lookupFor(model);
  const read = (type: any, raw: any) => {
    const decoded = model.decode(type, raw);
    return model.holdsSet(type) ? model.canon(type, decoded) : decoded;
  };
  const picked = (st: any, ps: { name: string; type: any }[]) => {
    const out: Record<string, unknown> = {};
    const picks = st["mbt::nondetPicks"];
    for (const p of ps) out[p.name] = read(p.type, picks[p.name].value);
    return out;
  };
  return states.map((st: any, i: number): Step => {
    const action: string = st["mbt::actionTaken"];
    const taken: string = traceActionText(witness && action?.startsWith(witnessAction("")) ? st.last : action);
    const t = transitions.get(taken);
    const v = evals.get(taken) ?? (refusal ? refusalEvals.get(taken) : undefined);
    const l = laws.get(taken);
    return {
      // Once any transition takes a sender, every event has one: the harness picks it for those that do not take it too (gen/harness.ts).
      event: t && { type: t.name, ...picked(st, model.sender && !t.params.some((p) => p.name === SENDER) ? [...t.params, { name: SENDER, type: model.sender }] : t.params) },
      evaluated: v && { name: v.name, picks: picked(st, v.params.filter((p) => p.from === "pick")), result: read(v.result, st.outcome.value) },
      law: l && { name: l.name, args: picked(st, l.params) },
      state: model.stateType ? read(model.stateType, st.state) : undefined,
      out: model.output && read(model.output.out, st.emitted),
      refined: model.refines && st.refined,
      lawsHold: st.lawsHold,
      fair: st.fairEnabled?.["#set"],
      tables: i || !model.opaques.length ? undefined : Object.fromEntries(model.opaques.map((o) => [o.name, {
        rows: st[`opaque_${o.name}`]["#map"].map(([k, v]: [any, any]) => [o.params.length === 1 ? [read(o.params[0].type, k)] : k["#tup"].map((x: any, j: number) => read(o.params[j].type, x)), read(o.result, v)]),
        otherwise: read(o.result, st[`opaque_${o.name}_else`]),
      }])),
    };
  });
}

export function readTrace(itf: string, model: Model, witness: boolean, refusal: boolean): Step[] {
  return readTraceObject(JSON.parse(itf), model, witness, refusal);
}

/** Make the generated code's opaque functions answer as the trace's tables do (`opaque` in gen/typescript.ts); returns the domain. */
export function standIn(domain: any, trace: Step[]) {
  const tables = trace[0]?.tables;
  if (!tables) return domain;
  for (const [name, { rows, otherwise }] of Object.entries(tables)) {
    if (rows.length > 0 && rows.every(([k]) => k.length === 1 && (k[0] === null || typeof k[0] !== "object"))) {
      const lookup = new Map<unknown, unknown>();
      for (const [k, v] of rows) if (!lookup.has(k[0])) lookup.set(k[0], v);
      domain.opaque[name] = (arg: unknown) => (lookup.has(arg) ? lookup.get(arg) : otherwise);
    } else {
      domain.opaque[name] = (...args: unknown[]) => { const row = rows.find(([k]) => isDeepStrictEqual(k, args)); return row ? row[1] : otherwise; };
    }
  }
  return domain;
}

/**
 * The simulator's seed, derived from what is simulated, so that the same harness always gives the same traces and a
 * counterexample can be had again; the fixed test profile gives nightly runs another seed.
 */
const seedFor = (seed: number, ...what: string[]) => String(parseInt(digest([String(seed), ...what].join("\0")).slice(0, 12), 16));

/**
 * Quint installs its evaluator the first time it simulates, and runs started together would race to. Until it is
 * installed, the first run in this process goes alone and the others wait for it; once it is, nothing waits.
 */
let firstRun: Promise<void> | undefined;
async function simulating<T>(root: string, go: () => Promise<T>): Promise<T> {
  if (evaluatorForCheck(root)) return go();
  if (firstRun) { await firstRun; return go(); }
  const run = go();
  firstRun = run.then(() => {}, () => {}).finally(() => { firstRun = undefined; });
  return run;
}

/** Simulated traces per run, at least: below this, a run is not split, since each run starts Quint's evaluator on the whole compiled harness. */
const SHARD_SAMPLES = 1000;
const MAX_SHARDS = 4;

/** What a spec's runs of Quint share: the check's memory, the model, and every file of Quint its harness reads. */
export interface Harness { memory: Memory; model: Model; files: Record<string, Input>; main?: string; reproduceIn?: string; compileKey?: object }
/** What a spec's harness reads: its modules, the harness itself, and the spec as the harness reads it where it has opaque functions. */
export function harnessFiles(spec: Spec, specs: Spec[], model: Model, witness?: { harness: string }): Record<string, Input> {
  const sim = model.opaques.length ? simulated(spec.qnt, model.opaques) : undefined;
  const file = witness ? witnessFile(model.name) : `${model.name}.run.qnt`;
  const text = witness?.harness ?? model.harness;
  return { ...modules(spec, specs), [file]: { text, key: text }, ...(sim ? { [`${model.name}.sim.qnt`]: { text: sim, key: codeOf(sim) } } : {}) };
}

async function ordinaryModelInput(spec: Spec, model: Model): Promise<Input | undefined> {
  const guides = model.guideNames;
  if (!guides.length || model.opaques.length) return;
  if (guides.some((name) => model.harness.includes(name) || model.guardHarness.includes(name))) return;
  const { ordinarySource } = await import("./witness-source.ts");
  const text = ordinarySource({ source: spec.qnt, module: spec.name, guides });
  if (text !== undefined) return { text, key: codeOf(text) };
}

/**
 * A harness as Quint parses and typechecks it, once for all its runs: the table of its definitions, and each `val` and
 * action of its run module as the expression a run names it by (simulator.ts). Undefined if Quint refuses the harness.
 */
interface CompiledParts { get: (name: string) => Input | undefined }
const compilations = new WeakMap<object, Promise<CompiledParts | undefined>>();
function compiled(harness: Harness): Promise<CompiledParts | undefined> {
  const { memory, model, files, main = `${model.name}.run.qnt` } = harness;
  const key = harness.compileKey ?? harness;
  let parts = compilations.get(key);
  if (!parts) compilations.set(key, parts = act(memory, "simulator", ["compile", main, "--main", `${model.name}_run`], `${SIMULATIONS}/${main.replace(/\.run\.qnt$/, "")}.compiled`, files)
    .then((r): CompiledParts | undefined => {
      if (!r.ok) return undefined;
      const cache = new Map<string, Input>();
      return {
        get(name: string) {
          let input = cache.get(name);
          if (!input && Object.hasOwn(r.files, name)) {
            const text = r.files[name];
            const hash = digest(text);
            input = name === TABLE ? { text, key: hash, sharedKey: hash } : { text, key: hash };
            cache.set(name, input);
          }
          return input;
        },
      };
    }));
  return parts;
}

/**
 * Simulate the harness until `invariant` breaks; returns the traces Quint wrote, and the command that runs the same
 * simulation again. Each run gives Quint's evaluator the compiled harness and writes the traces `quint run` writes for
 * the same arguments; a run that ends with no answer that way is run by `quint run` itself, which says why. One run uses
 * one core, so with `split` a large budget is split among up to four runs of a single thread, each with a seed of its
 * own; how it is split depends only on the budget, so the same harness always gives the same traces. When a run breaks
 * the invariant, the command is the one for that run. A run that ran is in gen/traces until the next check; one
 * remembered (action.ts) is not.
 */
export async function simulate(harness: Harness, invariant: string, traces: number, samples: number, step = "step", split = false, steps = STEPS, seed = 1, sampleLimit = samples): Promise<{ broken: boolean; traces: Step[][]; again: string }> {
  const { memory, model, files, main = `${model.name}.run.qnt`, reproduceIn = "gen" } = harness;
  const dir = `${SIMULATIONS}/${model.name}.${invariant}.${step}`;
  const witness = main === witnessFile(model.name);
  const refusal = main === refusalFile(model.name);
  const parts = await compiled(harness);
  const needed = [TABLE, ...["init", step, invariant].map(compiledAs)];
  const resolved = parts && needed.map((f) => [f, parts.get(f)] as const);
  const direct = resolved && resolved.every(([, input]) => input !== undefined)
    ? Object.fromEntries(resolved as [string, Input][]) : undefined;
  const shards = !split ? 1 : Math.max(1, Math.min(MAX_SHARDS, Math.floor(samples / SHARD_SAMPLES)));
  const found = shards > 1 && traces === 1 ? new AbortController() : undefined;
  const shardMemory: Memory = found ? { ...memory, actionSignal: memory.actionSignal ? AbortSignal.any([memory.actionSignal, found.signal]) : found.signal } : memory;
  const runs = Array.from({ length: shards }, async (_, k) => {
    const derivedSeed = seedFor(seed, files[main].text, invariant, step, String(samples), String(steps), ...(shards === 1 ? [] : [`${k} of ${shards}`]));
    const args = ["--main", `${model.name}_run`, "--step", step, "--invariant", invariant,
      "--max-samples", String(Math.ceil(sampleLimit / shards)), "--max-steps", String(steps), "--mbt", "--seed", derivedSeed, "--n-threads", "1"];
    const traceCount = Math.ceil(traces / shards);
    const bundleFile = "bundle.itf.json";
    const useBundle = process.env.VIBESTACK_BUNDLE_ITF === "1" && traceCount > 1;
    const simRun = ["run", main, ...args, "--n-traces", String(traceCount), "--out-itf", useBundle ? bundleFile : "{seq}.itf.json"];
    const cliRun = ["run", main, ...args, "--n-traces", String(traceCount), "--out-itf", "{seq}.itf.json"];
    const where = shards === 1 ? dir : `${dir}/${k}`;
    const again = `seed ${derivedSeed}; to simulate again: pnpm exec quint run ${reproduceIn}/${main} ${args.join(" ")}`;
    const simulated = async (fresh: boolean) => {
      const evaluated = direct && await simulating(shardMemory.root, () => act(shardMemory, "simulator", simRun, where, direct, { again: fresh }));
      const r = evaluated && (completed(evaluated) || evaluated.stopped) ? evaluated : await simulating(shardMemory.root, () => act(shardMemory, "quint", cliRun, where, files, { again: fresh }));
      if (r.stopped && found?.signal.aborted && !memory.actionSignal?.aborted) return { broken: false, traces: [] as Step[][], again };
      const broken = violated(r);
      if (broken) found?.abort();
      const bundled = r.files[bundleFile];
      if (bundled !== undefined) {
        const parsed = JSON.parse(bundled) as { states: any[] }[];
        if ((!r.ok && !broken) || !Array.isArray(parsed) || !parsed.length) throw new Error(`quint run did not complete (${again}):\n${r.out.trim()}`);
        return { broken, traces: parsed.map((obj) => readTraceObject(obj, model, witness, refusal)).filter((t) => t.length), again };
      }
      // In the order Quint wrote them, so that the same simulation always gives the traces in the same order.
      const written = Object.keys(r.files).filter((f) => f.endsWith(".itf.json")).sort((x, y) => parseInt(x, 10) - parseInt(y, 10) || x.localeCompare(y));
      // Anything other than "held" or "violated", each with a trace, is Quint failing to run.
      if ((!r.ok && !broken) || !written.length) throw new Error(`quint run did not complete (${again}):\n${r.out.trim()}`);
      return { broken, traces: written.map((f) => readTrace(r.files[f], model, witness, refusal)).filter((t) => t.length), again };
    };
    // A kept run whose trace does not parse was damaged where it ran, and is kept by every worktree and box that took
    // it: running it again keeps the new run in its place.
    try { return await simulated(false); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return simulated(true);
    }
  });
  // Every run finishes before anything is said, so that none is left writing into gen/.
  const done = await allDone(runs);
  return { broken: done.some((d) => d.broken), traces: done.flatMap((d) => d.traces), again: (done.find((d) => d.broken) ?? done[0]).again };
}

/**
 * Look for a state that breaks `invariant`, which is how a goal is shown reachable: in longer traces while none is
 * found, fewer of them as they lengthen, so each depth costs about as many events as `samples` traces of the first.
 */
export async function search(harness: Harness, invariant: string, step = "step", depths = DEPTHS, samples = WITNESS_SAMPLES, seed = 1): ReturnType<typeof simulate> {
  const searches = depths.map((steps) => ({ steps, budget: Math.ceil(samples * STEPS / steps) }));
  if (searches.length > 1) {
    for (const { steps, budget } of searches) {
      if (budget <= WITNESS_PREFLIGHT_SAMPLES) continue;
      const run = await simulate(harness, invariant, 1, budget, step, false, steps, seed, WITNESS_PREFLIGHT_SAMPLES);
      if (run.broken) return run;
    }
  }
  const splitSearch = process.env.VIBESTACK_SPLIT_SEARCH === "1";
  let run!: Awaited<ReturnType<typeof simulate>>;
  for (const { steps, budget } of searches) if ((run = await simulate(harness, invariant, 1, budget, step, splitSearch, steps, seed)).broken) break;
  return run;
}
const SEARCHED = `${WITNESS_SAMPLES} traces of ${STEPS} events and longer ones up to ${DEPTHS.at(-1)}`;

/**
 * Replay one Quint trace through the TypeScript domain; throws at the first difference. With the model, sets are
 * compared whatever their order and every definition the simulator evaluated is evaluated here too.
 */
export function replay(domain: any, trace: Step[], model?: Model) {
  const differ = (what: string) => new Error(`TypeScript and Quint disagree ${what}`);
  const canon = (type: any, value: unknown) => (model ? model.canon(type, value) : value);
  const evalsByName = model ? lookupFor(model).evalsByName : undefined;
  standIn(domain, trace);
  let s = domain.initial;
  let before = s;
  let emitted: unknown[] = [];
  for (const { event, evaluated, law, state, out, lawsHold } of trace) {
    if (event) {
      // Who sent the event travels beside it, as the program passes it (gen/typescript.ts).
      const { [SENDER]: by, ...carried } = event as Record<string, unknown>;
      if (!domain.enabled(s, carried, by)) throw differ(`on whether ${stringify(event)} is allowed in ${stringify(s)}`);
      const next = domain.step(s, carried, by);
      // Where transitions output, `step` returns the state and the output (gen/classify.ts, `Roles.output`).
      [before, s, emitted] = model?.output ? [s, next.state, next.out] : [s, next, []];
      if (model?.output && !isDeepStrictEqual(canon(model.output.out, emitted), out)) throw differ(`on what ${stringify(event)} outputs in ${stringify(before)}: TypeScript gives ${stringify(emitted)}, Quint gives ${stringify(out)}`);
    } else if (evaluated && evalsByName) {
      const v = evalsByName.get(evaluated.name)!;
      const args = v.params.map((p) => (p.from === "state" ? s : p.from === "prev" ? before : p.from === "emitted" ? emitted : evaluated.picks[p.name]));
      const got = canon(v.result, domain[v.name](...args));
      if (!isDeepStrictEqual(got, evaluated.result)) throw differ(`on ${v.name}(${args.map((a) => stringify(a)).join(", ")}): TypeScript gives ${stringify(got)}, Quint gives ${stringify(evaluated.result)}`);
    } else if (law && domain[law.name](...Object.values(law.args)) !== lawsHold)
      throw differ(`on ${law.name}${stringify(law.args)}: Quint says ${lawsHold}`);
    if (state !== undefined && !isDeepStrictEqual(canon(model?.stateType, s), state)) throw differ(`after ${stringify(event ?? "init")}: TypeScript reached ${stringify(s)}, Quint reached ${stringify(state)}`);
  }
}

/** The first rule a trace breaks, in the spec's words, and how many steps it took; undefined if it breaks none. */
function firstBreak(domain: any, model: Model, trace: Step[], cite: (def: string) => string): { why: string; steps: number } | undefined {
  standIn(domain, trace);
  let before: unknown;
  for (const [i, { event, law, evaluated, state, out, refined, lawsHold }] of trace.entries()) {
    const found = (why: string) => ({ why, steps: i + 1 });
    if (law && lawsHold === false) return found(`the law ${cite(law.name)} is false for ${stringify(law.args)}`);
    if (evaluated?.result === false && lawsHold === false && model.laws.some((l) => l.name === evaluated.name))
      return found(`the law ${cite(evaluated.name)} is false in state ${stringify(state)} with sampled parameters ${stringify(evaluated.picks)}`);
    const always = model.always.filter((a) => !domain[a](state)).map(cite);
    if (always.length) return found(`a reachable state breaks ${always.join(", ")}`);
    if (refined === false) {
      const { fn, of } = model.refines!;
      const u = event && of.transitions.find((u) => u.name === event.type);
      return found(!event ? `${cite(fn)} does not map the initial state onto ${of.alias}::initial`
        : u ? `${cite(event.type)} is not a step of ${of.alias}: it changes ${fn}, but not as ${of.alias}::${u.name}${u.guard ? `, allowed by ${of.alias}::${u.guard},` : ""} would`
        : `${cite(event.type)} changes ${fn}, but ${of.alias} has no transition ${event.type} for it to be`);
    }
    const steps = event ? model.steps.filter((r) => !domain[r.name](before, ...(r.via ? [event.type] : []), state, ...(r.out ? [out] : []))).map((r) => cite(r.name)) : [];
    if (steps.length) return found(`a step breaks ${steps.join(", ")}`);
    before = state;
  }
}

/**
 * The shortest fair run in a trace that breaks a `leadsTo` rule, and how many loops the trace holds. A run is a lasso: the
 * trace up to state `end`, then for ever either nothing (`loop === end`), which is fair if that state allows no fair event,
 * or the states from `loop` to `end`, equal at both ends, again and again, which is fair if it takes every weakly fair
 * event that each of its states allows and every strongly fair one that any allows. It breaks the rule if some state
 * `from` on it is followed by none, itself included, that the rule relates it to. A rule with a bound (`within_<rule>`)
 * is also broken by a trace in which that many events follow `from` and neither it nor any state they reach is related
 * to it; then `loop === end` is the state the last of them reaches, and `within` the bound.
 */
function lasso(domain: any, model: Model, trace: Step[]): { broken?: { rule: string; from: number; loop: number; end: number; within?: number }; loops: number } {
  standIn(domain, trace);
  const keys = trace.map((s) => stringify(s.state));
  const byRule = new Map(model.leadsTo.map((rule) => [rule, new Map<number, boolean>()]));
  const relates = (rule: string, i: number, j: number) => {
    const memo = byRule.get(rule)!;
    const at = i * trace.length + j;
    if (!memo.has(at)) memo.set(at, domain[rule](trace[i].state, trace[j].state));
    return memo.get(at)!;
  };
  const allowedSets = trace.map((s) => new Set(s.fair ?? []));
  const fairEntries = [...model.fair];
  const fair = (loop: number, end: number) => {
    if (!fairEntries.length) return true;
    const taken = new Set<string>();
    for (let i = loop + 1; i <= end; i++) {
      const t = trace[i].event?.type;
      if (t) taken.add(t);
    }
    const stop = Math.max(end, loop + 1);
    for (const [e, how] of fairEntries) {
      if (taken.has(e)) continue;
      if (how === "weak") {
        let allAllowed = true;
        for (let i = loop; i < stop; i++) if (!allowedSets[i].has(e)) { allAllowed = false; break; }
        if (allAllowed) return false;
      } else {
        for (let i = loop; i < stop; i++) if (allowedSets[i].has(e)) return false;
      }
    }
    return true;
  };
  for (const [rule, within] of model.within)
    for (let from = 0; from < trace.length; from++)
      for (let end = from, taken = 0; end < trace.length && !relates(rule, from, end); end++)
        if (end > from && trace[end].event && ++taken === within) return { broken: { rule, from, loop: end, end, within }, loops: 0 };
  let loops = 0;
  const seenStates = new Map<string, number[]>();
  const lastRelates = model.leadsTo.map(() => new Int32Array(trace.length).fill(-1));
  const scannedTo = model.leadsTo.map(() => new Int32Array(trace.length).fill(-1));
  for (let end = 0; end < trace.length; end++) {
    const prior = seenStates.get(keys[end]);
    const candidates = prior ? [...prior, end] : [end];
    if (prior) prior.push(end);
    else seenStates.set(keys[end], [end]);
    for (const loop of candidates) {
      if (loop < end) loops++;
      if (!fair(loop, end)) continue;
      for (let r = 0; r < model.leadsTo.length; r++) {
        const rule = model.leadsTo[r];
        const last = lastRelates[r];
        const scanned = scannedTo[r];
        for (let from = 0; from <= end; from++) {
          const minJ = from < loop ? from : loop;
          if (last[from] >= minJ) continue;
          const prevScanned = scanned[from];
          if (prevScanned < end) {
            for (let j = end; j > prevScanned; j--) {
              if (relates(rule, from, j)) { last[from] = j; break; }
            }
            scanned[from] = end;
          }
          if (last[from] < minJ) return { broken: { rule, from, loop, end }, loops };
        }
      }
    }
  }
  return { loops };
}

/**
 * What differs between two values, as `path = value` for each part that changed. Records and maps are compared
 * entry by entry; a variant whose tag changed, a list or a scalar is shown whole.
 */
const changes = (a: any, b: any, at = ""): string[] =>
  isDeepStrictEqual(a, b) ? []
  : b === undefined ? [`${at} removed`]
  : [a, b].every((x) => x && typeof x === "object" && !Array.isArray(x)) && a.tag === b.tag
    ? [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => changes(a[k], b[k], at ? `${at}.${k}` : k))
    : [`${at || "state"} = ${stringify(b)}`];

/**
 * A trace as the initial state, then each event with only what it changed, and what it output if anything, with `marks`
 * on the steps they name. A step not shown leaves the state as it was, so its mark goes on the last one shown before it.
 */
const showTrace = (trace: Step[], marks: [number, string][] = []) =>
  trace.map((s, at) => ({ ...s, at })).filter((s) => s.at === 0 || s.event || s.lawsHold === false).map(({ event, law, evaluated, state, out, lawsHold, at }, i, shown) => {
    const { type, ...args } = event ?? { type: "" };
    const what = event ? type + (Object.keys(args).length ? stringify(args) : "") : law ? `${law.name}${stringify(law.args)}` : evaluated ? `${evaluated.name}${stringify(evaluated.picks)}` : "initial";
    const result = (law || evaluated) && !event ? String(lawsHold) : i ? [...changes(shown[i - 1].state, state), ...(event && out?.length ? [`out ${stringify(out)}`] : [])].join(", ") || "no change" : stringify(state);
    const mark = marks.filter(([m]) => m >= at && m < (shown[i + 1]?.at ?? Infinity)).map(([, text]) => text).join("; ");
    return `      ${what.padEnd(30)} -> ${result}${mark && `   <- ${mark}`}`;
  }).join("\n");

/** The one simulation result that is not remembered: anything else comes back the same from the same harness and seed. */
const COULD_NOT_RUN = "the simulator could not run";

/** What simulating a spec found: the `always`, `sometimes` and `replay` results, and what the traces stage checks programs against. */
export interface OpaqueReplayTrace {
  readonly tables: NonNullable<Step["tables"]>;
  readonly events: NonNullable<Step["event"]>[];
}

export interface Simulation {
  said: Result[];
  tested?: Simulated;
  opaqueTraces?: OpaqueReplayTrace[];
  quintTraces?: Step[][];
}

const opaqueTraceKey = (value: unknown) => JSON.stringify(encodeCachedValue(value));

function selectOpaqueReplayTraces(traces: readonly Step[][], maxTraces = 100): OpaqueReplayTrace[] {
  const candidates = traces
    .filter((trace) => Boolean(trace[0]?.tables))
    .map((trace) => ({
      tables: trace[0]!.tables!,
      events: trace.flatMap((step) => (step.event ? [step.event] : [])),
    }));
  const nonEmpty = candidates.filter((c) => c.events.length > 0);
  const chosen = nonEmpty.length > 0 ? nonEmpty : candidates.slice(0, 1);
  const byTransition = new Map<string, OpaqueReplayTrace>();
  for (const candidate of chosen) {
    for (let i = 0; i < candidate.events.length; i++) {
      const type = candidate.events[i]!.type;
      const existing = byTransition.get(type);
      if (!existing || i + 1 < existing.events.length) {
        byTransition.set(type, { tables: candidate.tables, events: candidate.events.slice(0, i + 1) });
      }
    }
  }
  const kept = new Map<string, OpaqueReplayTrace>();
  for (const item of [...byTransition.values(), ...chosen]) {
    if (kept.size >= maxTraces) break;
    kept.set(opaqueTraceKey(item), item);
  }
  return [...kept.values()];
}

function witnessedIn(traces: Step[][], goals: string[]): Map<string, Step[]> {
  const pending = new Set(goals);
  const found = new Map<string, Step[]>();
  if (!pending.size) return found;
  for (const trace of traces) for (const [index, { evaluated }] of trace.entries()) {
    if (evaluated?.result !== true || !pending.has(evaluated.name)) continue;
    const earlier = found.get(evaluated.name);
    if (!earlier || earlier.length > index + 1) found.set(evaluated.name, trace.slice(0, index + 1));
  }
  return found;
}

const SPECS_AT_ONCE = 2 * os.availableParallelism();
let specsSimulating = 0;
const specsWaiting: (() => void)[] = [];
async function inTurn<T>(go: (waited: boolean) => Promise<T>): Promise<T> {
  const waited = specsSimulating >= SPECS_AT_ONCE;
  if (!waited) specsSimulating++;
  else await new Promise<void>((start) => specsWaiting.push(start));
  try {
    return await go(waited);
  } finally {
    const next = specsWaiting.shift();
    if (next) next();
    else specsSimulating--;
  }
}

/**
 * Simulate one spec and replay its traces through `domain`, its generated module. A spec is not simulated again while
 * what Quint reads is unchanged, and its results are not said again while its rules keep their names and the
 * definitions they held: the seed is part of what is simulated, so a failure comes back the same. A result cites a
 * rule at the line it is on now, so prose that moves the rules simulates nothing again. Only a simulator that could
 * not run is tried again.
 */
async function runMainAndAuxSimulations(
  memory: Memory,
  harness: Harness,
  guided: Harness | undefined,
  runMain: () => ReturnType<typeof simulate>,
  startAux: (targetHarness: Harness, targetGuided: Harness | undefined) => ReturnType<typeof simulate>[],
  isBroken: (run: Awaited<ReturnType<typeof simulate>>) => boolean,
): Promise<{ sim: Awaited<ReturnType<typeof simulate>>; probe?: Awaited<ReturnType<typeof simulate>>; searches?: Awaited<ReturnType<typeof simulate>>[] }> {
  const overlapAux = process.env.VIBESTACK_OVERLAP_AUX === "1" || memory.fresh;
  if (!overlapAux || !evaluatorForCheck(memory.root)) {
    const sim = await runMain();
    if (isBroken(sim)) return { sim };
    const [probe, ...searches] = await allDone(startAux(harness, guided));
    return { sim, probe, searches };
  }
  const auxAbort = new AbortController();
  const auxSignal = memory.actionSignal ? AbortSignal.any([memory.actionSignal, auxAbort.signal]) : auxAbort.signal;
  const auxMemory: Memory = { ...memory, actionSignal: auxSignal };
  const compileKey = harness.compileKey ?? harness;
  const guidedKey = guided ? (guided.compileKey ?? guided) : undefined;
  void compiled(harness).catch(() => {});
  const simPromise = runMain();
  const auxPromises = startAux(
    { ...harness, compileKey, memory: auxMemory },
    guided ? { ...guided, compileKey: guidedKey, memory: auxMemory } : undefined,
  );
  for (const p of auxPromises) void p.catch(() => {});
  try {
    const sim = await simPromise;
    if (isBroken(sim)) {
      auxAbort.abort();
      await Promise.allSettled(auxPromises);
      return { sim };
    }
    const [probe, ...searches] = await allDone(auxPromises);
    return { sim, probe, searches };
  } catch (error) {
    auxAbort.abort();
    await Promise.allSettled(auxPromises);
    throw error;
  }
}

export function simulation(memory: Memory, spec: Spec, specs: Spec[], model: Model, domainOrLoad: any, seed: number, retainQuint = false): Promise<Simulation> {
  const citation = (rule: Rule) => `"${rule.key}" (${spec.file}:\0${rule.key}\0)`;
  const ruleByDef = new Map<string, Rule>();
  for (const r of spec.rules) for (const d of r.defs) if (!ruleByDef.has(d)) ruleByDef.set(d, r);
  const cite = (def: string) => {
    const rule = ruleByDef.get(def);
    return rule ? citation(rule) : def;
  };
  const simulationSteps = STEPS + Math.max(0, ...model.within.values());
  const files = harnessFiles(spec, specs, model);
  const modelFile = `${model.name}.qnt`;
  const guardMain = `${model.name}.guard.run.qnt`;
  const guardInput = { text: model.guardHarness, key: model.guardHarness };
  const reproduceIn = `${SIMULATIONS}/${model.name}.ordinary`;
  const replayCommand = `quint run ${reproduceIn}/`;
  let reusable = true;
  let ordinary: Promise<Input | undefined> | undefined;
  const project = () => ordinary ??= ordinaryModelInput(spec, model).catch(() => { reusable = false; return undefined; });
  const key = {
    ...Object.fromEntries(Object.keys(files).sort().map((f) => [`input ${f}`, files[f].key])),
    guard: model.guardHarness,
    witness: model.witness?.harness ?? "",
    refusal: model.refusal ? `${model.refusal.harness}\0${REFUSAL_GUIDE_STEPS}` : "",
    spec: spec.file,
    rules: spec.rules.map((r) => `${r.key}\0${r.defs.join(" ")}`).join("\n"),
    profile: String([SAMPLES, WITNESS_SAMPLES, WITNESS_PREFLIGHT_SAMPLES, COMPARED_SAMPLES, REPLAYED, LASSO_TRACES, simulationSteps, ...DEPTHS, seed]),
    ...(retainQuint ? { quintReplay: "v1" } : {}),
    ...(model.opaques.length ? { opaqueReplay: "v2" } : {}),
  };
  let originalTraces: Step[][] | undefined;
  return remembered<Simulation>(memory, entry(memory.root, "simulate", spec.name, key), async (memory) => {
    const domain = typeof domainOrLoad === "function" ? await domainOrLoad() : domainOrLoad;
    const mainInput = await project();
    const harness: Harness = mainInput ? { memory, model, files: { ...files, [modelFile]: mainInput }, reproduceIn } : { memory, model, files };
    const guided = model.witness && { memory, model, files: harnessFiles(spec, specs, model, model.witness), main: witnessFile(model.name) } satisfies Harness;
    const said: Result[] = [];
    let tested: Simulated | undefined;
    let opaqueTraces: OpaqueReplayTrace[] | undefined;
    /** A result concerns the rules it cites. */
    const say = (ok: boolean, stage: Result["stage"], summary: string, detail = "") => {
      const rules = spec.rules.filter((r) => `${summary}\n${detail}`.includes(citation(r))).map((r) => ({ file: spec.file, key: r.key }));
      said.push({ ok, stage, summary, detail, where: spec.file, ...(rules.length ? { rules } : {}) });
    };
    try {
      type Run = Awaited<ReturnType<typeof simulate>>;
      /**
       * Report the shortest trace of these runs that breaks a rule, cut at the break, with the command that runs
       * the simulation it came from again; false if none breaks one.
       */
      const broke = (runs: Run[]): boolean => {
        const bad = runs.filter((run) => run.broken).flatMap((run) => run.traces.flatMap((t) => { const b = firstBreak(domain, model, t, cite); return b ? [{ t: t.slice(0, b.steps), why: b.why, again: run.again }] : []; }))
          .sort((x, y) => x.t.length - y.t.length)[0];
        if (!bad) return false;
        const lastEvent = bad.t.findLast((s) => s.event)?.event?.type;
        const guard = model.transitions.find((t) => t.name === lastEvent)?.guard;
        const callers = lastEvent && !guard ? [...spec.qnt.matchAll(/^pure def (\w+)[^]*?(?=^pure |(?![^]))/gm)]
          .filter(([text, name]) => name !== lastEvent && new RegExp(`\\b${lastEvent}\\(`).test(text)).map(([, name]) => name) : [];
        // One repair is always available: refuse the event when its result would break the rule. A reason is better.
        const brokenRule = lastEvent ? model.always.find((a) => !standIn(domain, bad.t)[a](bad.t[bad.t.length - 1].state)) : undefined;
        const hint = lastEvent && !bad.why.startsWith("the law") ? `\n      the last event is ${cite(lastEvent)}${guard ? `; its guard ${guard} let it through` : "; it has no guard"}`
          + (callers.length ? `\n      ${callers.join(", ")} call${callers.length > 1 ? "" : "s"} it, so it may be a helper taken for an event because it takes the state first and returns it: give it the state as its second parameter, or return something smaller` : "")
          + (brokenRule ? `\n      if no better reason can be found: refuse ${lastEvent} when its result would break ${brokenRule}` : "") : "";
        say(false, "always", `${bad.why}: fix the model, or add the rule that forbids this trace`, `${showTrace(bad.t)}${hint}\n      ${bad.again}`);
        return true;
      };
      // The first run goes alone: Quint installs its evaluator on first use, and runs started together would race to.
      // The rest are independent and overlap. The probe, in which the simulator also evaluates every definition it
      // can, supplies more traces to replay. Each witness search stops at its goal or at a broken rule, whichever
      // comes first (see the harness). All of them finish before anything is reported, failures included.
      // The usual starting states each get a whole bounded interval after them.
      const tryGuide = (goal: string, invariant: string, target: Harness | undefined = guided) => {
        const path = model.witness?.paths.get(goal);
        return target && path && simulate(target, invariant, 1, 1, witnessAction(goal), false, path.length + 1 + Number(!!model.opaques.length), seed);
      };
      const startAux = (targetHarness: Harness, targetGuided: Harness | undefined) => [
        simulate(targetHarness, "inv", REPLAYED, COMPARED_SAMPLES, "probe", true, STEPS, seed),
        ...model.sometimes.map(async (w) => {
          const invariant = `never_${w}`;
          const run = await tryGuide(w, invariant, targetGuided);
          if (run?.broken) return run;
          return search(targetHarness, invariant, "step", DEPTHS, WITNESS_SAMPLES, seed);
        }),
      ];
      const initial = await runMainAndAuxSimulations(
        memory,
        harness,
        guided,
        () => simulate(harness, "inv", model.leadsTo.length ? LASSO_TRACES : REPLAYED, SAMPLES, "step", true, simulationSteps, seed),
        startAux,
        (run) => broke([run]),
      );
      const sim = initial.sim;
      if (!initial.probe || !initial.searches) return { said, tested };
      const probe = initial.probe;
      const searches = initial.searches;
      const witnesses = model.sometimes.map((w, i) => ({ w, run: searches[i] }));
      const supplemental = [probe, ...searches.filter((run) => run.broken)];
      if (broke(supplemental)) return { said, tested };
      if (sim.broken || probe.broken) throw new Error(`the simulator reports a broken rule that no trace shows (${sim.again})`);
      if (!sim.traces.length && !probe.traces.length) {
        say(false, "always", `no table the simulator chose for ${model.opaques.map((o) => o.name).join(", ")} satisfies the laws stated with them, for every value tried: the laws may contradict each other, or define <name>Values to try results that satisfy them`, `      ${sim.again}`);
        return { said, tested };
      }
      const traces = [sim, ...supplemental].flatMap((run) => run.traces);
      // Each guard should allow its event in some reachable state and refuse it in another. One that never allows it
      // makes the event impossible, and every rule then holds of it trivially, so nothing else would notice: that
      // fails, as an unreached `sometimes` goal does. One that never refuses it may restate a rule, guard against
      // input from outside, or refuse only beyond the simulator's reach: that is reported, not failed.
      // The traces so far usually show both sides; the simulator searches only for what they do not, and each such
      // search also stops at a broken rule (see the harness), which is then reported as any other.
      const guarded = model.transitions.filter((t) => t.guard);
      const seen = new Map(guarded.map((t) => [t.guard!, { allows: false, refuses: false }]));
      const guardOf = new Map(guarded.map((t) => [t.name, t.guard!]));
      const observeGuard = ({ event, evaluated }: Step) => {
        const guard = event && guardOf.get(event.type);
        if (guard) seen.get(guard)!.allows = true;
        if (evaluated && seen.has(evaluated.name)) seen.get(evaluated.name)![evaluated.result ? "allows" : "refuses"] = true;
      };
      traces.flat().forEach(observeGuard);
      const routes = [...model.witness?.paths ?? []].filter(([goal, path]) => seen.has(goal) && path.some((name) => {
        const guard = guardOf.get(name);
        return guard && !seen.get(guard)!.allows;
      }));
      const allowances = await allDone(routes.map(([goal]) => tryGuide(goal, `never_allows_${goal}`)!));
      if (broke(allowances)) return { said, tested };
      for (const [i, run] of allowances.entries()) {
        if (!run.broken) continue;
        const [goal, path] = routes[i];
        const trace = run.traces.find((steps) => isDeepStrictEqual(steps.flatMap(({ event }) => event ? [event.type] : []), path));
        if (!trace) throw new Error(`the simulator reported an allowance of ${goal} without its transition path (${run.again})`);
        trace.forEach(observeGuard);
        traces.push(trace);
      }
      const neverAllowed: { t: (typeof guarded)[number]; again?: string }[] = [];
      const neverRefused: string[] = [];
      // The harness has a witness invariant for every guard whose arguments the simulator can supply. The searches
      // run at once and are read in the guards' order. Only a guard that never allows its event fails the check, so
      // only that search goes deeper and gets the witness budget; one that never refuses it is only reported.
      const missing = guarded.flatMap((t) => (["allows", "refuses"] as const).filter((side) => !seen.get(t.guard!)![side]).map((side) => ({ t, side })));
      let positive: Harness | undefined;
      let refusal: Harness | undefined;
      const refusalTraces: Step[][] = [];
      const searched = await allDone(missing.map(async ({ t, side }) => {
        const guard = t.guard!;
        if (!model.evals.some((v) => v.name === guard)) return;
        if (side === "allows") {
          const run = await search(positive ??= { ...harness, main: guardMain, files: { ...harness.files, [guardMain]: guardInput } },
            `never_allows_${guard}`, positiveGuardProbe(guard), DEPTHS, WITNESS_SAMPLES, seed);
          return { run, focused: false };
        }
        const invariant = `never_refuses_${guard}`;
        if (model.refusal?.guards.has(guard)) {
          const main = refusalFile(model.name);
          const text = model.refusal.harness;
          const run = await simulate(refusal ??= { memory, model, main, files: { ...files, [main]: { text, key: text } } },
            invariant, 1, 1, refusalEvaluation(guard), false, REFUSAL_GUIDE_STEPS, seed);
          if (run.broken) return { run, focused: true };
        }
        return { run: await search(harness, invariant, "probe", [STEPS], SAMPLES, seed), focused: false };
      }));
      for (const [i, { t, side }] of missing.entries()) {
        const found = searched[i];
        if (found?.run.broken) {
          const { run, focused } = found;
          if (broke([run])) return { said, tested };
          if (focused) {
            if (!run.traces.some((trace) => trace.some(({ evaluated }) => evaluated?.name === t.guard && evaluated?.result === false)))
              throw new Error(`the simulator reported a refusal of ${t.guard} with no matching trace (${run.again})`);
            refusalTraces.push(...run.traces);
          } else traces.push(...run.traces);
          seen.get(t.guard!)![side] = true;
        } else if (side === "refuses") neverRefused.push(t.guard!);
        else neverAllowed.push({ t, again: found?.run.again });
      }
      // A `leadsTo` rule is broken by a fair run that never gets where it should: one of these traces, then nothing
      // or a loop for ever (simulate.ts, `lasso`).
      const runsOf = model.leadsTo.length ? sim.traces.map((t) => ({ t, ...lasso(domain, model, t) })) : [];
      const live = runsOf.filter((r) => r.broken).sort((x, y) => x.broken!.end - y.broken!.end)[0];
      if (live) {
        const { rule, from, loop, end, within } = live.broken!;
        const shown = showTrace(live.t.slice(0, end + 1), [[from, `${rule} is owed from here`],
          [loop, within ? "the bound runs out here" : loop === end ? "the run may stop here" : "the run goes round from here"]]);
        say(false, "always", within ? `a run breaks ${cite(rule)} within its bound (\`within_${rule} = ${within}\`): neither the state marked nor the next ${within} that events lead to is one the rule relates it to. Fix the model, or raise the bound`
          : `a fair run breaks ${cite(rule)}: no state after the one marked is one the rule relates it to, and the run ${loop === end
          ? "may stop at the last state, since no fair event is possible there. Declare fair the event that should come next (`fair_<event>`), or fix the model"
          : "may repeat its loop for ever, taking every fair event it must. Fix the model, or declare fair the event that should break the loop (\"strong\" if it is possible only at times)"}`,
        `${shown}\n      ${sim.again}`);
        return { said, tested };
      }
      const retained = witnessedIn(probe.traces, witnesses.filter(({ w, run }) => !run.broken && !model.witness?.paths.has(w)).map(({ w }) => w));
      const reached = witnesses.map(({ w, run }) => {
        const fallback = retained.get(w);
        if (fallback) {
          replay(domain, fallback, model);
          return { w, run, goal: fallback };
        }
        const goal = run.broken ? run.traces.filter((t) => standIn(domain, t)[w](t.at(-1)?.state) === true).sort((a, b) => a.length - b.length)[0] : undefined;
        if (!goal && run.broken) throw new Error(`TypeScript and Quint disagree on the violation of never_${w} in the witness search: ${run.again}`);
        return { w, run, goal };
      });
      const loops = runsOf.reduce((n, r) => n + r.loops, 0);
      say(true, "always", `no rule broken in ${SAMPLES + COMPARED_SAMPLES} simulated traces`
        + (model.leadsTo.length ? `, and no fair run that stops or loops in ${sim.traces.length} of them breaks a \`leadsTo\` rule (${loops} loops found)` : ""));
      const journeys = reached.flatMap(({ w, run, goal }) => {
        say(!!goal, "sometimes", goal ? `${w} is reachable`
          : `${cite(w)} was not reached in ${SEARCHED}: a guard is too strict, a transition is missing, or the goal needs values the simulator does not try`, goal ? "" : `      ${run.again}`);
        return goal ? [{ w, trace: goal }] : [];
      });
      for (const { t, again } of neverAllowed) {
        const causes = ["the guard is too strict", "a transition that leads to the states it needs is missing", `the event becomes possible only after more than ${DEPTHS.at(-1)} events`,
          ...(t.guardParams.length ? [`it needs values the simulator does not try (define ${t.guardParams.map((p) => `${p}Values`).join(" or ")})`] : [])];
        say(false, "sometimes", `${t.name} in ${cite(t.name)} never happened: its guard ${t.guard} refused it in every state reached${again ? ` in ${SEARCHED}` : ""}, so every rule holds of it trivially. Either ${causes.slice(0, -1).join(", ")} or ${causes.at(-1)}`, again ? `      ${again}` : "");
      }
      if (guarded.some((t) => seen.get(t.guard!)!.allows))
        say(true, "sometimes", `${guarded.filter((t) => seen.get(t.guard!)!.allows).length} of ${guarded.length} guards allow their event in some reachable state`
          + (neverRefused.length ? `; never seen to refuse it within ${STEPS} events or for any value tried, so check that each restricts what its rule says: ${neverRefused.join(", ")}` : ", and refuse it in another"));
      const replayed = refusalTraces.length ? [...traces, ...refusalTraces] : traces;
      for (const t of replayed) replay(domain, t, model);
      if (retainQuint) originalTraces = replayed;
      const compared = new Set(replayed.flatMap((t) => t.flatMap((s) => (s.evaluated ? [s.evaluated.name] : []))));
      const missed = [...model.evals.map((v) => v.name).filter((n) => !compared.has(n)), ...model.uncompared];
      say(true, "replay", `generated TypeScript agrees with Quint on ${replayed.length} traces: every state${model.laws.length ? ", every law" : ""}, and ${compared.size} definitions evaluated on them`
        + (missed.length ? `; not compared on their own, because the simulator had no arguments for them: ${missed.join(", ")}` : ""));
      if (model.stateType) {
        tested = conformanceFound(model, spec, traces, journeys);
        if (model.opaques.length) opaqueTraces = selectOpaqueReplayTraces(traces);
      }
    } catch (e) {
      if (e instanceof InstallationChanged) throw e;
      const mismatch = (e as Error).message.startsWith("TypeScript and Quint disagree");
      say(false, mismatch ? "replay" : "always", mismatch ? "this is a bug in the generator (vibestack/gen.ts, vibestack/gen/), not in the spec" : COULD_NOT_RUN, indent((e as Error).message));
    }
    return {
      said,
      ...(tested ? { tested: encodeCachedValue(tested) as Simulated } : {}),
      ...(originalTraces ? { quintTraces: encodeCachedValue(originalTraces) as Step[][] } : {}),
      ...(opaqueTraces ? { opaqueTraces: encodeCachedValue(opaqueTraces) as OpaqueReplayTrace[] } : {}),
    };
  }, ({ said }) => reusable && !said.some((r) => r.summary === COULD_NOT_RUN), inTurn).then(async ({ said, tested, opaqueTraces, quintTraces }) => {
    let replayReady = true;
    if (said.some((row) => row.detail.includes(replayCommand))) {
      const mainInput = await project();
      if (mainInput) {
        try {
          const directory = path.join(memory.root, reproduceIn);
          fs.mkdirSync(directory, { recursive: true });
          const sources = { ...files, [modelFile]: mainInput, ...(model.guardHarness ? { [guardMain]: guardInput } : {}) };
          for (const [file, input] of Object.entries(sources)) writeWhole(path.join(directory, file), input.text);
        } catch {
          replayReady = false;
        }
      } else replayReady = false;
    }
    const lines = new Map(spec.rules.map((r) => [r.key, r.line]));
    const placed = (text: string) => text.replace(/\0([^\0]*)\0/g, (_, key: string) => String(lines.get(key)));
    const detail = (text: string) => replayReady ? text : text.split("\n").map((line) => line.includes(replayCommand) ? "      Could not restore the Quint inputs for replay." : line).join("\n");
    return {
      said: said.map((r) => ({ ...r, summary: placed(r.summary), detail: placed(detail(r.detail)) })),
      ...(tested ? { tested: decodeCachedValue(tested) as Simulated } : {}),
      ...(quintTraces ? { quintTraces: originalTraces ?? decodeCachedValue(quintTraces) as Step[][] } : {}),
      ...(opaqueTraces ? { opaqueTraces: decodeCachedValue(opaqueTraces) as OpaqueReplayTrace[] } : {}),
    };
  });
}
