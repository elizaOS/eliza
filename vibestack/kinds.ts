// A spec's instances, checked against their kinds (gen/kinds.ts says what each is). Quint type-checks the instances
// beside what gen knows of the spec's machine and evaluates every rule of each kind on them, in one run of the
// simulator's worker that is remembered like any other (action.ts); a second run asks the `wfAll` rules of every
// instance in the project at once. What a rule finds is a failure of the spec that holds the instance, at its line.
import path from "node:path";
import { act } from "./action.ts";
import type { Memory } from "./cache.ts";
import { taken, type Model } from "./gen.ts";
import { askedAs, derivedField, instanceTs, instanceType, instanceValue, plain, problems, reflectFile, reflectModule, reflecting, type Kind, type KindRule } from "./gen/kinds.ts";
import type { Json } from "./gen/types.ts";
import { codeOf, heading, modules, type Instance, type Spec } from "./parse.ts";
import { VALUES } from "./simulator.ts";
import type { Input } from "./action.ts";

/** An instance as Quint evaluated it. */
interface Evaluated { spec: Spec; instance: Instance; kind: Kind; value: Json }
/** What a spec's instances come to: the module that was checked, the constants gen/<name>.ts gains, and each value. */
export interface Held { spec: Spec; reflect: string; ts: string[]; evaluated: Evaluated[] }

const IR = "ir.json";
const ACROSS = "kinds_across";

/**
 * Whether a variant's type has a variant that carries something, by the types of every module Quint read. Two sums
 * that share a variant's name and differ in this cannot be told apart in a trace, so a value with that variant fails.
 */
function carryingIn(ir: Json): (tag: string) => boolean {
  const carries = new Map<string, Set<boolean>>();
  for (const module of ir.modules ?? []) for (const d of module.declarations ?? []) {
    if (d.kind !== "typedef" || d.type?.kind !== "sum") continue;
    const fields: Json[] = d.type.fields.fields;
    const some = fields.some((f) => !(f.fieldType.kind === "tup" && !(f.fieldType.fields.fields ?? []).length));
    for (const f of fields) carries.set(f.fieldName, new Set([...carries.get(f.fieldName) ?? [], some]));
  }
  return (tag) => {
    const known = carries.get(tag);
    if (known?.size === 2) throw new Error(`the variant ${tag} belongs to two types the instances read, one whose variants carry something and one whose do not: name one of them otherwise`);
    return known?.has(true) ?? false;
  };
}

/**
 * One run of Quint on `text`, a module beside `inputs`: the values of what it asks, or why there are none, with each
 * error at its spec's line and each value Quint could not compute named by what it asked (`named`).
 */
async function evaluated(memory: Memory, file: string, main: string, text: string, inputs: Record<string, Input>, where: (source: string, line: number) => string, named: (asked: string) => string): Promise<{ values: Json; carrying: (tag: string) => boolean }> {
  const ran = await act(memory, "simulator", ["evaluate", file, "--main", main, "--out", IR], { tempPrefix: "vibestack-kinds-" }, { ...inputs, [file]: { text, key: codeOf(text) } });
  const ir = ran.files[IR] ? JSON.parse(ran.files[IR]) : undefined;
  const errors: string[] = (ir?.errors ?? []).map((e: Json) => {
    const at = e.locs?.[0];
    return `${at ? `${where(path.basename(at.source), at.start.line)}  ` : ""}${e.explanation}`;
  });
  // The evaluator says which asked value it could not compute, one line each (simulator.ts, `evaluate`).
  const failed = [...ran.stderr.matchAll(/^error: (eval_\d+): (.*)$/gm)].map(([, asked, why]) => `${named(asked)}: ${why}`);
  if (errors.length || failed.length || !ran.files[VALUES]) throw new Error([...errors, ...failed].join("\n") || (ran.stderr + ran.out).trim() || "Quint could not evaluate the instances");
  return { values: JSON.parse(ran.files[VALUES]).states[0], carrying: carryingIn(ir) };
}

const strings = (v: Json): string[] => (typeof v === "string" ? [v] : v !== null && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
const broken = (e: Pick<Evaluated, "spec" | "instance" | "kind">, rule: KindRule, found: string, among = "") =>
  `${e.spec.file}:${e.instance.line}: ${e.instance.name} breaks ${rule.name}${among}, "${rule.heading}" (${e.kind.spec.file}:${rule.line}): ${found}`;

/**
 * Checks the instances a spec holds. It fails with every problem a rule of their kinds finds in one, each at the
 * instance's line with the rule's; with Quint's own errors in them; and where an instance names a step whose guard
 * says something of the sender that the table of who it admits cannot hold, since no rule could then be trusted on it.
 */
// eslint-disable-next-line no-control-regex
export function kindModText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function kindModSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const kindModValueIdFields = new Set(["module", "name", "kind", "step"])
const kindModValueSourceFields = new Set([])
export function kindModValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (kindModValueIdFields.has(field)) return kindModText(value)
    if (kindModValueSourceFields.has(field)) return kindModSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(kindModValue(item, depth + 1, seen, field))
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
      const clean = kindModText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (kindModValueIdFields.has(field) || kindModValueSourceFields.has(field)) ? field : clean
      const cleaned = kindModValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function kindModName(value: unknown): string {
  return typeof value === "string" ? kindModText(value) : ""
}

export function kindForModule(kinds: Map<string, Kind>, module: string): Kind | undefined {
  const plain = kindModText(module);
  for (const [name, kind] of kinds) if (kindModText(name) === plain) return kind;
  return undefined;
}

export async function holding(memory: Memory, spec: Spec, specs: Spec[], model: Model, kinds: Map<string, Kind>): Promise<Held> {
  const mine = spec.kinds.map((use) => kindForModule(kinds, use.module)!);
  const withMachine = specs.some((s) => kindModText(s.name) === "machine" && s.file.startsWith("std/"));
  const { text, asked } = reflecting(spec, { sender: model.sender, steps: model.transitions.map((t) => t.name), admits: model.admits }, mine, withMachine);
  const inputs = [spec, ...mine.map((kind) => kind.spec), ...specs.filter((s) => withMachine && s.name === "machine")].reduce((into, s) => modules(s, specs, into), {} as Record<string, Input>);
  const lines = spec.held.split("\n").length;
  const { values, carrying } = await evaluated(memory, reflectFile(spec.name), reflectModule(spec.name), text, inputs, (source, line) => {
    const owner = source === reflectFile(spec.name) ? spec : specs.find((s) => `${kindModText(s.name)}.qnt` === kindModText(source));
    return owner === spec && (line === 0 || line >= lines) ? `${spec.file}: in what gen asks of its instances:` : `${owner?.file ?? source}:${line + 1}`;
  }, (name) => {
    const { instance, kind, rule } = asked[Number(name.slice(askedAs(0).length - 1))];
    return `${spec.file}:${instance.line}: ${instance.name}${rule ? `, asked ${rule.name} (${kind.spec.file}:${rule.line}),` : ""} could not be evaluated`;
  });
  const answers = asked.map((a, at) => ({ ...a, answer: plain(values[askedAs(at)], carrying) }));
  const found: string[] = [];
  const evaluatedAll: Evaluated[] = [];
  const ts: string[] = [];
  const typed = new Set([...model.exports.types, ...model.exports.values]);
  for (const { instance, kind, answer } of answers.filter((a) => !a.rule)) {
    const of = answers.filter((a) => a.instance === instance && a.rule);
    for (const { rule, answer: said } of of) if (rule!.role === "wf") for (const problem of problems(said)) found.push(broken({ spec, instance, kind }, rule!, problem));
    const derived = Object.fromEntries(of.filter((a) => a.rule!.role === "derived").map((a) => [derivedField(a.rule!.name), a.answer]));
    const value = instanceValue(answer, derived);
    for (const step of model.admits?.steps ?? []) {
      if (step.exact || !strings(value).map((text) => kindModText(text)).includes(kindModText(step.name))) continue;
      const guard = model.transitions.find((t) => kindModText(t.name) === kindModText(step.name))?.guard;
      found.push(`${spec.file}:${instance.line}: ${instance.name} names the step ${step.name}, whose guard ${guard} says something of \`by\` together with the state or another parameter, so who it admits cannot be listed and no rule can be checked against it: write what depends on \`by\` alone as a conjunct of its own`);
    }
    const clash = Object.keys(derived).find((field) => Object.hasOwn(answer, field))
      ?? [instance.name, instanceType(instance.name)].find((name) => taken(name) || (name !== instance.name && typed.has(name)));
    if (clash) found.push(`${spec.file}:${instance.line}: ${instance.name}: \`${clash}\` is taken, by a field of the instance, a name of the spec or one the generated code uses, where gen writes the instance: name one of them otherwise`);
    typed.add(instanceType(instance.name));
    const origin = spec.rules.find((r) => r.defs.includes(instance.name));
    ts.push(...instanceTs(instance.name, value, origin ? `/** ${heading(origin).replace(/\*\//g, "* /")} (${spec.file}) */\n` : ""));
    evaluatedAll.push({ spec, instance, kind, value: answer });
  }
  if (found.length) throw new Error(found.join("\n"));
  // Every instance of each type together, for a program that serves them all: a list it need not write, and cannot shorten.
  const byType = new Map<string, Evaluated[]>();
  for (const e of evaluatedAll) byType.set(e.instance.type.split("::").pop()!, [...byType.get(e.instance.type.split("::").pop()!) ?? [], e]);
  ts.push(``, `/** Every instance this spec declares, by the name of its kind's type. */`, `//@ skip`,
    `export const instances: { ${[...byType].map(([type, of]) => `readonly ${type}: readonly [${of.map((e) => instanceType(e.instance.name)).join(", ")}]`).join("; ")} } = { ${[...byType].map(([type, of]) => `${type}: [${of.map((e) => e.instance.name).join(", ")}]`).join(", ")} };`);
  return { spec, reflect: text, ts, evaluated: evaluatedAll };
}

/**
 * Asks every `wfAll` rule of the instances of the whole project together, which no spec's own check can: two routes
 * with one path may be in two specs. A problem is blamed on each instance without which the rule no longer finds it,
 * asked again of the others; where none is, on every instance the rule was asked of.
 */
export async function holdingAll(memory: Memory, specs: Spec[], held: Held[]): Promise<Map<string, string[]>> {
  const all = held.flatMap((h) => h.evaluated);
  const rules = [...new Set(all.map((e) => e.kind))].flatMap((kind) => kind.rules.filter((rule) => rule.all).map((rule) => ({ kind, rule, of: all.filter((e) => e.kind === kind && e.instance.type.split("::").pop() === rule.of) })))
    .filter(({ of }) => of.length);
  const found = new Map<string, string[]>();
  if (!rules.length) return found;
  const holders = [...new Set(rules.flatMap(({ of }) => of.map((e) => e.spec)))];
  const kindsUsed = [...new Set(rules.map(({ kind }) => kind))];
  const inputs = [...holders, ...kindsUsed.map((kind) => kind.spec), ...holders.flatMap((spec) => spec.kinds.map((use) => specs.find((s) => s.name === use.module)!)),
    ...specs.filter((s) => s.name === "machine" && s.file.startsWith("std/"))].reduce((into, s) => modules(s, specs, into), {} as Record<string, Input>);
  for (const h of held) inputs[reflectFile(h.spec.name)] = { text: h.reflect, key: codeOf(h.reflect) };
  /** Each rule asked of every declaration in `asks`, including instances with the same value. */
  const ask = async (asks: { kind: Kind; rule: KindRule; of: Evaluated[] }[]) => {
    const text = [
      `module ${ACROSS} {`,
      ...holders.map((spec, at) => `import ${reflectModule(spec.name)} as I${at} from "./${reflectFile(spec.name).replace(/\.qnt$/, "")}"`),
      ...kindsUsed.map((kind, at) => `import ${kind.spec.name} as K${at} from "./${kind.spec.name}"`),
      ...asks.map(({ kind, rule, of }, at) => `pure val ${askedAs(at)} = K${kindsUsed.indexOf(kind)}::${rule.name}(List(${of.map((e) => `I${holders.indexOf(e.spec)}::${e.instance.name}`).join(", ")}))`),
      `}`,
      ``,
    ].join("\n");
    const { values, carrying } = await evaluated(memory, `${ACROSS}.qnt`, ACROSS, text, inputs, (source, line) => `${specs.find((s) => `${s.name}.qnt` === source)?.file ?? source}:${line + 1}`,
      (name) => { const { kind, rule } = asks[Number(name.slice(askedAs(0).length - 1))]; return `${rule.name} (${kind.spec.file}:${rule.line}) could not be evaluated on the project's ${rule.of}s`; });
    return asks.map((_, at) => problems(plain(values[askedAs(at)], carrying)));
  };
  const first = await ask(rules);
  const broke = rules.flatMap((r, at) => (first[at].length ? [{ ...r, problems: first[at] }] : []));
  if (!broke.length) return found;
  const without = broke.flatMap((r) => r.of.map((e) => ({ ...r, left: e, of: r.of.filter((other) => other !== e) })));
  const again = await ask(without);
  for (const r of broke) for (const problem of r.problems) {
    const blamed = without.filter((w, at) => w.rule === r.rule && w.kind === r.kind && !again[at].includes(problem)).map((w) => w.left);
    for (const e of blamed.length ? blamed : r.of) found.set(e.spec.name, [...found.get(e.spec.name) ?? [], broken(e, r.rule, problem, ` beside the project's other ${r.rule.of}s`)]);
  }
  return found;
}
