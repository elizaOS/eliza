// Kinds and instances (SPEC.md, "Kinds and instances"). A kind is a library spec under kinds/: a record type, and the
// rules an instance of it must meet, `wf<Rule>(x)` and `wfAll<Rule>(xs)`, each returning the problems it finds, and
// `derived<Name>(x)`, a field gen fills in. An instance is a `pure val` of that type in the spec that owns the machine
// it binds. This module says what a kind declares, writes the Quint that asks each rule of each instance beside what
// gen knows of the machine (`reflected`), reads the answers, and prints an instance as a TypeScript constant. Running
// Quint on it is kinds.ts.
import type { Instance, Rule, Spec } from "../parse.ts";
import { expandBuiltins, expandListHelpers, heading } from "../parse.ts";
import type { Admission } from "./admits.ts";
import { fail, type Json } from "./types.ts";

/** A rule of a kind: `of` is the record type it is about, and `all` whether it takes every instance of it at once. */
export interface KindRule { name: string; of: string; role: "wf" | "derived"; all: boolean; line: number; heading: string }
/** What a kind spec declares: its types, and its rules. */
export interface Kind { spec: Spec; types: string[]; rules: KindRule[] }

/** The names gen gives a spec that holds instances: what it knows of the spec's machine, its senders by name, and, in its module, the instances together. */
export const REFLECTED = ["reflected", "senderName", "instances"];
/** The module gen writes beside a spec that holds instances, gen/<name>.reflect.qnt. */
export const reflectModule = (name: string) => `${name}_reflect`;
export const reflectFile = (name: string) => `${name}.reflect.qnt`;
/** The spec that says what a machine is to a kind (std/machine.md), as a module. */
const MACHINE = "machine";
const ASKED = "eval_";

/**
 * What a kind declares, read off its typed module. A rule's name says what it is: `wf…` and `wfAll…` return the
 * problems found, as a set, or whether there is none, as a bool; `derived…` returns a value. Each takes one instance,
 * or for `wfAll…` the list of them all.
 */
// eslint-disable-next-line no-control-regex
export function kindText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\^@-\^_\u007f-\^_]/gu, "").trim()
}

// Keys only: string values are payload and reach the reader byte-for-byte
// (multi-line text, ZWNJ/ZWJ, variation selectors, padding), non-plain
// values pass through untouched, and the exact spelling wins a key collision.
export function kindValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => kindValue(item))
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    const plain: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const normalised = kindText(key)
      if (!Object.hasOwn(plain, normalised) || key === normalised) {
        Object.defineProperty(plain, normalised, {
          value: kindValue(item), enumerable: true, writable: true, configurable: true,
        })
      }
    }
    return plain
  }
  return value
}

export function kindName(value: unknown): string {
  return typeof value === "string" ? kindText(value) : ""
}

export function kindOf(spec: Spec, ir: Json): Kind {
  const declarations: Json[] = ir.modules.find((m: Json) => kindName(m.name) === kindText(spec.name))?.declarations ?? [];
  const types = declarations.filter((d) => kindName(d.kind) === "typedef" && kindName(d.type?.kind) === "rec").map((d) => kindText(d.name as string));
  const rules = declarations.flatMap((d): KindRule[] => {
    const named = kindName(d.kind) === "def" ? kindText(d.name as string).match(/^(wfAll|wf|derived)[A-Z]/) : null;
    if (!named) return [];
    const origin = spec.rules.find((r: Rule) => r.defs.includes(d.name));
    const at = `${spec.file}:${origin?.line ?? 1}: ${d.name}`;
    const type = ir.types[d.id]?.type;
    const all = named[1] === "wfAll";
    const [taken] = type?.kind === "oper" && type.args.length === 1 ? type.args : [];
    const of = all ? (taken?.kind === "list" ? taken.elem : undefined) : taken;
    if (of?.kind !== "const" || !types.includes(of.name)) {
      return fail(all ? `${at}: a \`wfAll\` rule takes the list of every instance of one record type this kind declares, as in \`${d.name}(xs: List[${types[0] ?? "Kind"}])\``
        : `${at}: a \`${named[1]}\` rule takes one instance of a record type this kind declares, as in \`${d.name}(x: ${types[0] ?? "Kind"})\`, and nothing else`);
    }
    if (named[1] !== "derived" && type.res.kind !== "set" && type.res.kind !== "bool") fail(`${at}: a \`${named[1]}\` rule returns the set of problems it finds, empty where there is none, or a bool`);
    return [{ name: kindText(d.name), of: kindText(of.name), role: named[1] === "derived" ? "derived" : "wf", all, line: origin?.line ?? 1, heading: origin ? heading(origin) : kindText(d.name) }];
  });
  return { spec, types, rules };
}

/** One thing asked of Quint: an instance's own value, or what a rule makes of it. */
export interface Asked { instance: Instance; kind: Kind; rule?: KindRule }

const text = (s: string) => JSON.stringify(s);

/**
 * gen/<name>.reflect.qnt: the spec's instances and the kinds it imports, each on the line the spec has it, so that an
 * error Quint finds in one is at the spec's own line; before them, on the first line, the spec's own definitions and
 * what gen knows of its machine; and after them one `pure val` for each thing asked.
 */
export function reflecting(spec: Spec, machine: { sender: Json | undefined; steps: string[]; admits: Admission | undefined }, kinds: Kind[], withMachine: boolean): { text: string; asked: Asked[] } {
  // The held lines are the spec's own Quint, so they take the same expansions its module does (parse.ts, `finish`).
  const lines = expandBuiltins(expandListHelpers(spec.held), reflectModule(spec.name)).text.split("\n");
  const names = machine.admits?.senders ?? [];
  const senderType = machine.sender?.kind === "const" ? machine.sender.name as string : undefined;
  const reflected = !withMachine ? [] : [
    `import ${MACHINE} as vibestack_machine from "./${MACHINE}"`,
    ...(senderType && names.length ? [`pure def senderName(by: ${senderType}): str = match by { ${names.map((n) => `| ${n} => ${text(n)}`).join(" ")} }`] : []),
    `pure val reflected: vibestack_machine::MachineRef = { spec: ${text(spec.name)}, steps: Set(${machine.steps.map(text).join(", ")}), senders: Set(${names.map(text).join(", ")}), admits: Set(${(machine.admits?.steps ?? []).flatMap((s) => s.admitted.map((by) => `(${text(s.name)}, ${text(by)})`)).join(", ")}) }`,
  ];
  // Each kind's rules are reached through a name gen gives it, whichever way the spec imported the kind.
  const qualified = (kind: Kind) => `vibestack_kind_${kinds.indexOf(kind)}`;
  lines[0] = [`module ${reflectModule(spec.name)} {`, `import ${spec.name}.* from "./${spec.name}"`, ...reflected, ...kinds.map((kind) => `import ${kind.spec.name} as ${qualified(kind)} from "./${kind.spec.name}"`)].join(" ");
  const asked: Asked[] = [];
  const ask = (instance: Instance, kind: Kind, called: string, rule?: KindRule) => {
    lines.push(`pure val ${ASKED}${asked.length} = ${rule ? `${called}(${instance.name})` : instance.name}`);
    asked.push({ instance, kind, rule });
  };
  for (const instance of spec.instances) {
    const [written, alias] = instance.type.split("::").reverse();
    const kind = kinds.find((k) => k.types.includes(written) && spec.kinds.some((use) => use.module === k.spec.name && (alias ? use.alias === alias : use.star || use.names.includes(written))))
      ?? fail(`${spec.file}:${instance.line}: internal: ${instance.name} is of no kind this spec imports`);
    ask(instance, kind, instance.name);
    for (const rule of kind.rules) if (!rule.all && rule.of === written) ask(instance, kind, `${qualified(kind)}::${rule.name}`, rule);
  }
  return { text: [...lines, "}", ""].join("\n"), asked };
}

/** The name under which the answers to `asked[at]` come back. */
export const askedAs = (at: number) => `${ASKED}${at}`;

/**
 * A value as Quint's trace format writes it, as generated TypeScript holds one: a set or a tuple as an array, a map as
 * an object, a variant that carries nothing as its name where its type has no variant that carries anything, and any
 * other variant as `{ tag, value }`. `carrying` says whether a variant's type has one that carries something.
 */
export function plain(rawV: Json, carrying: (tag: string) => boolean): Json {
  const v = kindValue(rawV) as Json;
  const next = (x: Json) => plain(x, carrying);
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(next);
  if (typeof v["#bigint"] === "string") {
    const n = Number(v["#bigint"]);
    return Number.isSafeInteger(n) ? n : fail(`an instance holds the integer ${v["#bigint"]}, beyond 2^53, where TypeScript cannot hold it exactly`);
  }
  if (Array.isArray(v["#set"])) return [...new Map(v["#set"].map((item: Json) => { const p = next(item); return [JSON.stringify(p), p] as const; })).values()].sort((a: Json, b: Json) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0));
  if (Array.isArray(v["#tup"])) return v["#tup"].map(next);
  if (Array.isArray(v["#map"])) return Object.fromEntries(v["#map"].map(([k, x]: [Json, Json]) => { const key = next(k); return [String(typeof key === "object" ? JSON.stringify(key) : key), next(x)]; }));
  if (typeof v.tag === "string" && Object.keys(v).length === 2 && "value" in v) {
    const empty = Array.isArray(v.value?.["#tup"]) && !v.value["#tup"].length;
    return empty ? (carrying(kindText(v.tag)) ? { tag: kindText(v.tag) } : kindText(v.tag)) : { tag: kindText(v.tag), value: next(v.value) };
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, next(x)]));
}

/** A value as a spec would write it, for a message: `("hold", "Shopper")`. */
export const shown = (v: Json): string =>
  Array.isArray(v) ? `(${v.map(shown).join(", ")})`
  : v !== null && typeof v === "object" ? (typeof v.tag === "string" ? `${v.tag}${"value" in v ? `(${shown(v.value)})` : ""}` : `{ ${Object.entries(v).map(([k, x]) => `${k}: ${shown(x)}`).join(", ")} }`)
  : JSON.stringify(v);

/** The problems a `wf` rule found: the members of the set it returned, or its one failure to hold. */
export const problems = (answer: Json): string[] => (answer === true ? [] : answer === false ? ["it does not hold"] : (answer as Json[]).map(shown));

/** Whether a value is what `reflected` is: all a kind's rules need of a machine, of which a program needs only its name. */
const isMachine = (v: Json) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join() === "admits,senders,spec,steps";

const literalType = (v: Json): string =>
  Array.isArray(v) ? `readonly [${v.map(literalType).join(", ")}]`
  : v !== null && typeof v === "object" ? `{ ${Object.entries(v).map(([k, x]) => `readonly ${JSON.stringify(k)}: ${literalType(x)}`).join("; ")} }`
  : JSON.stringify(v);

/** What a program reads of an instance: its fields, the fields its kind derives, and of its machine the name alone. */
export function instanceValue(value: Json, derived: Record<string, Json>): Json {
  const trimmed = (v: Json): Json => (isMachine(v) ? { spec: kindText(v.spec) } : Array.isArray(v) ? v.map(trimmed) : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [kindText(k), trimmed(x)])) : v);
  return { ...trimmed(value), ...(kindValue(derived) as Record<string, Json>) };
}

/** The type a program knows an instance by: its name with a capital. */
export const instanceType = (rawName: string) => { const name = kindText(rawName); return name ? name[0].toUpperCase() + name.slice(1) : fail(`an instance type name must be visible, not ${JSON.stringify(rawName)}`); };
/** The field a `derived<Name>` rule fills in. */
export const derivedField = (rawRule: string) => { const rule = kindText(rawRule); return rule.length > 7 ? rule[7].toLowerCase() + rule.slice(8) : fail(`a derived rule name must be derived<Name>, not ${JSON.stringify(rawRule)}`); };

/**
 * An instance in gen/<name>.ts: an interface of exactly its value, named after it, so that a compiler's message names
 * the instance and does not print it, and the constant of that type. A proof has nothing to say of an instance, which
 * the kind's rules checked at gen, and LemmaScript cannot read a tuple of records: it knows the type by a name alone
 * and leaves the constant out.
 */
export function instanceTs(name: string, value: Json, doc: string): string[] {
  const fields = Object.entries(value).map(([k, x]) => `readonly ${JSON.stringify(k)}: ${literalType(x)}`).join("; ");
  return [``, `${doc}//@ declare-type ${instanceType(name)} = string`, `export interface ${instanceType(name)} { ${fields} }`, `${doc}//@ skip`, `export const ${name}: ${instanceType(name)} = ${JSON.stringify(value)};`];
}
