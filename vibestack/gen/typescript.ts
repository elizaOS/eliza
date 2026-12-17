// The TypeScript module for one spec: its types, its definitions with their proof obligations, and, for a state
// machine, the event type and the functions that apply and admit events.
import { SENDER, type Opaque, type Param, type Roles, type Transition } from "./classify.ts";
import type { Printer } from "./print.ts";
import type { Json, Types } from "./types.ts";
import { sealedSig } from "./secrecy.ts";

/** The names a module defines beside the spec's, and the locals of what it defines (TAKEN in gen.ts). */
// eslint-disable-next-line no-control-regex
export function tsGenNameText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function tsGenNameSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const tsGenNameValueIdFields = new Set(["name", "predicate", "type", "kind", "source"])
const tsGenNameValueSourceFields = new Set([])
export function tsGenNameValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (tsGenNameValueIdFields.has(field)) return tsGenNameText(value)
    if (tsGenNameValueSourceFields.has(field)) return tsGenNameSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(tsGenNameValue(item, depth + 1, seen, field))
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
      const clean = tsGenNameText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (tsGenNameValueIdFields.has(field) || tsGenNameValueSourceFields.has(field)) ? field : clean
      const cleaned = tsGenNameValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function tsGenNameName(value: unknown): string {
  return typeof value === "string" ? tsGenNameText(value) : ""
}

export const EMITTED = ["Event", "opaque", "inv", "enabled", "step", "parseEvent", "parseState", "parseLegacyState", "parseStoredState", "encodeStoredState", "parseSender", "toWireJson", "encodeState", "admits", "initialHolds", "current", "event", "raw", "Secret", "Plain", "Checked"];
/** Prefixes reserved for the helpers a module may carry for itself, each named `<helper>_<module>`, and for local bindings. */
export const HELPERS = ["quotient", "remainder", "quotientBig", "remainderBig", "mapNew", "mapPut", "mapHas", "exact", "equal", "nth", "get", "reveal", "conceal", "lookup\\d+", "nthOr\\d+", "removeAt\\d+", "union\\d+", "typed\\d+", "snapshot", "adapter", "local"];

export interface Source {
  /** The line that opens the file, and one import line per spec this one imports. */
  header: string[];
  typedefs: Json[];
  vals: Json[];
  funs: Json[];
  sig: (d: Json) => { params: Param[]; result: Json };
  typeOf: (id: number) => Json;
  /** The doc comment that ties a definition to its rule in the spec; empty if it has none. */
  doc: (def: string) => string;
  /** One of the module's own top-level names, as this rendering spells it. */
  local: (name: string) => string;
  /** The spec's file, for messages. */
  source: string;
  /** The generated module's name, which a brand of its own names. */
  module: string;
}

export function typescript({ header, typedefs, vals, funs, sig, typeOf, doc, local: L, source, module }: Source, roles: Roles, types: Types, print: Printer, helper: (which: string) => string): string {
  const { tsType, declaration, parsers, hasWideInt } = types;
  print.prepare({ vals, funs, sig });
  const runtimeDoc = (text: string): string => {
    if (print.proof) return text;
    if (!text) return `/** @throws {never} */\n`;
    return text.replace(/\s*\*\/\n$/, " @throws {never} */\n");
  };
  const pureTag = print.proof ? "" : " @throws {never}";
  const valType = (d: Json): Json => (d.typeAnnotation && hasWideInt(d.typeAnnotation) ? d.typeAnnotation : typeOf(d.id));
  const funResult = (d: Json, inferredResult: Json): Json => (d.typeAnnotation?.res && hasWideInt(d.typeAnnotation.res) ? d.typeAnnotation.res : inferredResult);
  // The module Node runs marks its sets, for the Schemas read off it (gen/vibe.ts); the prover's is spelled as it was.
  const carriedType = print.proof ? tsType : (t: Json) => types.declared(t, true);
  const { transitions, always, steps, laws, opaques, sender, output, refines } = roles;
  const state = roles.stateType && tsType(roles.stateType);
  // Where some transition has output, `step` returns it beside the state, and a transition without output outputs nothing.
  const nothing = output && `([] as ${tsType(output.out)})`;
  const outputs = (s: string) => (output ? `{ state: ${s}, out: ${nothing} }` : s);
  // A refining spec's step leaves the abstract state as it was, or takes the abstract step of its name (SPEC.md,
  // "Refinement"; gen/harness.ts, `refined`).
  const abstract = (n: string) => `${refines!.of.module}_${n}`;
  const refined = (t: Transition, before: string, after: string) => {
    const [from, to] = [before, after].map((s) => `${L(refines!.fn)}(${s})`);
    const u = refines!.of.transitions.find((u) => tsGenNameText(u.name) === tsGenNameText(t.name));
    const guard = u?.guard ? `${abstract(u.guard)}(${[from, ...u.guardParams].join(", ")}) && ` : "";
    return `${to} === ${from}${u ? ` || (${guard}${to} === ${abstract(u.name)}(${[from, ...u.params.map((p) => p.name)].join(", ")})${u.emits ? ".state" : ""})` : ""}`;
  };
  // Who sent an event is never part of it: the program passes it to `enabled` and `step` from what it trusts.
  const carried = (t: Transition) => t.params.filter((p) => tsGenNameText(p.name) !== SENDER);
  const by = sender ? `, ${SENDER}: ${tsType(sender)}` : "";
  const out: string[] = [...header, ``, ...typedefs.map((d) => doc(d.name) + declaration(d, !print.proof))];
  // Only in the code Node runs: what a predicate on a sum narrows to, for the shell to name.
  if (!print.proof) out.push(...roles.subsets.map((s) => `${doc(s.predicate)}export type ${s.name} = Extract<${tsType(s.of)}, ${s.held.map((v) => JSON.stringify(v)).join(" | ")}>;`));
  // Only in the code Node runs: the values a predicate `valid<Name>` held of, which it narrows to as a type guard.
  const checked = (name: string) => (print.proof ? undefined : roles.checks.find((c) => tsGenNameText(c.predicate) === tsGenNameText(name)));
  if (!print.proof) out.push(...roles.checks.map((c) => `${doc(c.predicate)}export type ${c.name} = Checked<${JSON.stringify(`${module}.${c.predicate}`)}, ${types.declared(c.of)}>;`));
  if (state) out.push(
    ``,
    `/** One variant per transition in the spec${sender ? `, without \`${SENDER}\`: who sent it is passed beside it` : ""}. */`,
    `export type ${L("Event")} =`,
    ...transitions.map((t) => `  | { type: ${JSON.stringify(t.name)}${carried(t).map((p) => `; ${p.name}: ${carriedType(p.type)}`).join("")} }`).map((l, i, all) => (i === all.length - 1 ? l + ";" : l)),
  );
  // The program gives each opaque function, and replay the table a trace chose (simulate.ts, `standIn`). The proof
  // knows one only by its type and the laws assumed of it: LemmaScript declares an extern without its body.
  const signature = (o: Opaque, arrow = ":") => `(${o.params.map((p) => `${p.name}: ${tsType(p.type)}`).join(", ")})${arrow} ${tsType(o.result)}`;
  if (opaques.length) out.push(
    ``,
    `/** The spec's opaque functions, which the program sets before it calls anything that uses them. */`,
    `//@ skip`,
    `export const ${L("opaque")}: { ${opaques.map((o) => `${o.name}?: ${signature(o, " =>")}`).join("; ")} } = {};`,
  );
  for (const o of opaques) out.push(
    ``,
    `${doc(o.name)}//@ extern`,
    `//@ pure`,
    `export function ${L(o.name)}${signature(o)} {`,
    `  const given = ${L("opaque")}.${o.name};`,
    `  if (!given) throw new Error(${JSON.stringify(`${o.name} is opaque in ${source}: set opaque.${o.name} first`)});`,
    `  return given(${o.params.map((p) => p.name).join(", ")});`,
    `}`,
  );
  out.push(``, ...vals.map((d) => {
    const t = valType(d);
    return `${doc(d.name)}export const ${L(d.name)}: ${tsType(t)} = ${print.constant(d.expr, d.typeAnnotation ?? t)};`;
  }));
  if (state) out.push(
    ``,
    `/** Every \`always\` rule at once. Holds initially and after every transition.${pureTag} */`,
    `//@ pure`,
    `export function ${L("inv")}(current: ${state}): boolean {`,
    `  return ${always.length ? always.map((a) => `${L(a)}(current)`).join(" && ") : "true"};`,
    `}`,
  );
  for (const d of funs) {
    const { params, result } = print.proof ? sig(d) : sealedSig(d, sig, types);
    const ret = funResult(d, result);
    const t = transitions.find((t) => tsGenNameText(t.name) === tsGenNameText(d.name));
    // One `ensures` per rule, so a failed proof names the rule that the transition breaks. The transition has no
    // precondition: its guarantees are conditional instead, so that a guard may itself look at the transition's result.
    const given = t && `(${L("inv")}(${params[0].name})${t.guard ? ` && ${L(t.guard)}(${[params[0].name, ...t.guardParams].join(", ")})` : ""}) ==> `;
    const after = t?.emits ? "\\result.state" : "\\result";
    const contract = t ? [
      ...(refines ? [`  //@ ensures ${given}(${refined(t, params[0].name, after)})`] : []),
      ...always.map((a) => `  //@ ensures ${given}${L(a)}(${after})`),
      ...steps.map((r) => `  //@ ensures ${given}${L(r.name)}(${[params[0].name, ...(r.via ? [JSON.stringify(t.name)] : []), after, ...(r.out ? [t.emits ? "\\result.out" : "[]"] : [])].join(", ")})`),
    ] : laws.some((l) => tsGenNameText(l.name) === tsGenNameText(d.name)) ? [`  //@ ensures \\result === true`] : [];
    out.push(
      ``,
      `${runtimeDoc(doc(d.name))}//@ pure`,
      `export function ${L(d.name)}(${params.map((p) => `${p.name}: ${tsType(p.type)}`).join(", ")}): ${checked(d.name) ? `${params[0].name} is ${checked(d.name)!.name}` : tsType(ret)} {`,
      ...contract,
      ...print.body(d.expr.expr, d.expr.params, d.typeAnnotation?.res ?? ret).map((l) => `  ${l}`),
      `}`,
    );
  }
  const call = (fn: string, params: string[]) => `${L(fn)}(${["current", ...params.map((p) => (tsGenNameText(p) === SENDER ? p : `event.${p}`))].join(", ")})`;
  const admits = (t: Transition) => call(t.guard!, t.guardParams);
  const applies = (t: Transition) => call(t.name, t.params.map((p) => p.name));
  const when = (t: Transition) => `event.type === ${JSON.stringify(t.name)}`;
  // An event may carry more than its type names, which `parseEvent` drops; a state or a sender is exactly its type.
  const carries = parsers();
  const events = transitions.map((t) => {
    const ps = carried(t);
    if (!ps.length) return `    if (type === ${JSON.stringify(t.name)}) return { type: ${JSON.stringify(t.name)} };`;
    const steps = ps.flatMap((p, i) => {
      const keyLit = JSON.stringify(p.name);
      return [
        `const r${i} = Object.hasOwn(raw, ${keyLit}) ? raw[${keyLit}] : undefined;`,
        `const p${i} = ${carries.parse(`r${i}`, p.type)};`,
        `if (p${i} === undefined) return undefined;`,
      ];
    });
    return `    if (type === ${JSON.stringify(t.name)}) { ${steps.join(" ")} return { ${[`type: ${JSON.stringify(t.name)}`, ...ps.map((p, i) => `${p.name}: p${i}`)].join(", ")} }; }`;
  });
  // As the spec declares the type, whose fields keep the names of their types, a secret's too: an inferred type may not.
  const whole = (t: Json, supportLegacyMapKeys = false) => {
    const exactly = parsers(true, supportLegacyMapKeys);
    const d = t.kind === "const" ? undefined : types.named(t);
    const expr = exactly.parse("x", d ? { kind: "const", name: d.name } : t);
    return { lines: exactly.lines().map((l) => `  ${l}`), expr, readsLegacyMapKeys: exactly.readsLegacyMapKeys() };
  };
  const stateParser = state ? whole(roles.stateType, !print.proof) : undefined;
  const storageCodec = stateParser?.readsLegacyMapKeys ?? false;
  const parseStateImpl = storageCodec ? helper("adapter_state") : L("parseState");
  const senderParser = sender ? whole(sender) : undefined;
  if (state) out.push(
    ``,
    `/** Do the rules allow this event${sender ? `, from this sender,` : ""} in this state?${pureTag} */`,
    `//@ pure`,
    `export function ${L("enabled")}(current: ${state}, event: ${L("Event")}${by}): boolean {`,
    ...transitions.map((t) => `  if (${when(t)}) return ${t.guard ? admits(t) : "true"};`),
    `  return false;`,
    `}`,
    ``,
    `/** Apply an event${sender ? ` from \`${SENDER}\`, whom the program knows from what it trusts, never from the event` : ""}. An event the rules do not allow leaves the state unchanged${output ? "; the result holds the state and what the event output" : ""}.${pureTag} */`,
    `//@ pure`,
    `export function ${L("step")}(current: ${state}, event: ${L("Event")}${by}): ${output ? tsType(output.type) : state} {`,
    `  //@ requires ${L("inv")}(current)`,
    `  //@ ensures ${L("inv")}(\\result${output ? ".state" : ""})`,
    ...transitions.map((t) => {
      const condition = when(t);
      const guard = t.guard ? admits(t) : undefined;
      const result = t.emits ? applies(t) : outputs(applies(t));
      return `  if (${condition}) return ${guard ? `${guard} ? ${result} : ${outputs("current")}` : result};`;
    }),
    `  return ${outputs("current")};`,
    `}`,
    ``,
    `/**`,
    ` * Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program:`,
    ` * the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy`,
    ` * with exactly the fields the event has, so nothing the caller keeps can change it afterwards.${pureTag}`,
    ` */`,
    `//@ skip`,
    `export function ${L("parseEvent")}(x: unknown): ${L("Event")} | undefined {`,
    `  try {`,
    `    if (typeof x !== "object" || x === null || Array.isArray(x)) return undefined;`,
    `    const raw = x as Record<string, unknown>;`,
    `    const type = Object.hasOwn(raw, "type") ? raw.type : undefined;`,
    ...carries.lines().map((l) => `  ${l}`),
    ...events,
    `    return undefined;`,
    `  } catch {`,
    `    return undefined;`,
    `  }`,
    `}`,
    ``,
    `/**`,
    ` * Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must`,
    ` * have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing`,
    ` * twice, prototype-free maps) and satisfy every \`always\` rule. The result is a fresh copy, so nothing the caller`,
    ` * keeps can change it afterwards.${pureTag}`,
    ` */`,
    `//@ skip`,
    ...(storageCodec ? [
      `export function ${L("parseState")}(x: unknown): ${state} | undefined {`,
      `  return ${parseStateImpl}(x, false);`,
      `}`,
      ``,
      `/** Decode state persisted by Vibestack 0.3.4 and earlier, where every string map key has one extra "$".${pureTag} */`,
      `//@ skip`,
      `export function ${L("parseLegacyState")}(x: unknown): ${state} | undefined {`,
      `  return ${parseStateImpl}(x, true);`,
      `}`,
      ``,
      `//@ skip`,
    ] : []),
    `${storageCodec ? "" : "export "}function ${parseStateImpl}(x: unknown${storageCodec ? ", legacyMapKeys: boolean" : ""}): ${state} | undefined {`,
    `  try {`,
    ...stateParser!.lines,
    `    const parsed: ${state} | undefined = ${stateParser!.expr};`,
    `    return parsed !== undefined && ${L("inv")}(parsed) ? parsed : undefined;`,
    `  } catch {`,
    `    return undefined;`,
    `  }`,
    `}`,
    ``,
    `/** Proof obligation: the initial state satisfies every \`always\` rule. */`,
    `export function ${L("initialHolds")}(): ${state} {`,
    `  //@ ensures ${L("inv")}(\\result)`,
    ...(refines ? [`  //@ ensures ${L(refines.fn)}(\\result) === ${abstract("initial")}`] : []),
    `  return ${L("initial")};`,
    `}`,
  );
  // Only in the code Node runs: the prover has the guards themselves.
  if (roles.admits && !print.proof) out.push(
    ``,
    `/** Who each transition's guard can admit: the senders that its conditions on \`${SENDER}\` alone do not refuse. */`,
    `export const ${L("admits")}: { ${roles.admits.steps.map((s) => `readonly ${s.name}: readonly [${s.admitted.map((v) => JSON.stringify(v)).join(", ")}]`).join("; ")} } = { ${roles.admits.steps.map((s) => `${s.name}: [${s.admitted.map((v) => JSON.stringify(v)).join(", ")}]`).join(", ")} };`,
  );
  if (sender) out.push(
    ``,
    `/** Validate and copy the trusted sender supplied beside an event.${pureTag} */`,
    `//@ skip`,
    `export function ${L("parseSender")}(x: unknown): ${tsType(sender)} | undefined {`,
    `  try {`,
    ...senderParser!.lines,
    `    return ${senderParser!.expr};`,
    `  } catch {`,
    `    return undefined;`,
    `  }`,
    `}`,
  );
  const usesWideInts = !print.proof && (
    print.usesBigInt
    || print.helpers.has("quotientBig")
    || print.helpers.has("remainderBig")
    || typedefs.some((d) => hasWideInt({ kind: "const", name: d.name }))
    || vals.some((d) => hasWideInt(valType(d)))
    || funs.some((d) => {
      const s = sig(d);
      return hasWideInt(funResult(d, s.result)) || s.params.some((p) => hasWideInt(p.type));
    })
    || (roles.stateType !== undefined && hasWideInt(roles.stateType))
  );
  if (usesWideInts) {
    out.push(
      ``,
      `/** Serialize a value containing wide integers (\`bigint\`) to wire JSON as canonical decimal strings. @throws {never} */`,
      `//@ skip`,
      `export function ${L("toWireJson")}(value: unknown): string {`,
      `  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));`,
      `}`,
    );
    if (state) out.push(
      ``,
      `/** Serialize a state to wire JSON, encoding wide integers (\`bigint\`) as canonical decimal strings. @throws {never} */`,
      `//@ skip`,
      `export function ${L("encodeState")}(current: ${state}): string {`,
      `  return ${L("toWireJson")}(current);`,
      `}`,
    );
  }
  if (state && storageCodec) out.push(...storageCodecLines(state, L, usesWideInts));
  // The helpers come last: which are needed is known only once every definition has been printed.
  emitHelpers(print, helper, out);
  // A secret's brand, what generated code reads one as, and a check's brand are types of the machine runtime beside the module.
  const runtime = ["Checked", "Plain", "Secret"].filter((n) => out.some((line) => new RegExp(`\\b${n}<`).test(line)));
  if (runtime.length) out.splice(header.length, 0, `import type { ${runtime.join(", ")} } from "./_machine.ts";`);
  if (!print.proof && !typedefs.length && !vals.length && !funs.length && !opaques.length && !header.some((line) => line.startsWith("import "))) out.push("export {};");
  return [...out, ``].join("\n");
}

function storageCodecLines(state: string, L: Source["local"], usesWideInts: boolean): string[] {
  const storageVersion = JSON.stringify("vibestack.state/1");
  return [
    ``,
    `/** Decode versioned local storage or a state written by Vibestack 0.3.4 and earlier. @throws {never} */`,
    `//@ skip`,
    `export function ${L("parseStoredState")}(x: unknown): ${state} | undefined {`,
    `  try {`,
    `    return Array.isArray(x) && x.length === 2 && x[0] === ${storageVersion}`,
    `      ? ${L("parseState")}(x[1]) : ${L("parseLegacyState")}(x);`,
    `  } catch {`,
    `    return undefined;`,
    `  }`,
    `}`,
    ``,
    `/** Record the format of string map keys in generated Machine storage. @throws {never} */`,
    `//@ skip`,
    `export function ${L("encodeStoredState")}(current: ${state}): string {`,
    `  return ${usesWideInts ? L("toWireJson") : "JSON.stringify"}([${storageVersion}, current]);`,
    `}`,
  ];
}

function emitHelpers(print: Printer, helper: (which: string) => string, out: string[]) {
  const pureTag = print.proof ? "" : " @throws {never}";
  print.lookups.forEach(({ map, key, of, stored }, i) => out.push(
    ``,
    `/** What a map holds for a key, or \`otherwise\` if it holds nothing for it.${pureTag} */`,
    `//@ pure`,
    `export function ${helper(`lookup${i}`)}(m: ${map}, k: ${key}, otherwise: ${of}): ${of} {`,
    `  const key = ${stored};`,
    // In Node's code the cast states what Object.hasOwn established, for projects that index strictly (noUncheckedIndexedAccess).
    `  return ${print.proof ? "key in m ? m[key]" : `Object.hasOwn(m, key) ? (m[key] as ${of})`} : otherwise;`,
    `}`,
  ));
  print.nthOrs.forEach((elem, i) => out.push(
    ``,
    `/** The element at index \`i\`, or \`otherwise\` if outside the list.${pureTag} */`,
    `//@ pure`,
    `export function ${helper(`nthOr${i}`)}(xs: ${elem}[], i: number, otherwise: ${elem}): ${elem} {`,
    `  return 0 <= i && i < xs.length ? ${print.proof ? "xs[i]" : `(xs[i] as ${elem})`} : otherwise;`,
    `}`,
  ));
  print.removeAts.forEach((elem, i) => out.push(
    ``,
    `/** The list without the element at index \`i\`, or unchanged if outside the list.${pureTag} */`,
    `//@ pure`,
    `export function ${helper(`removeAt${i}`)}(xs: ${elem}[], i: number): ${elem}[] {`,
    `  return 0 <= i && i < xs.length ? xs.slice(0, i).concat(xs.slice(i + 1)) : xs;`,
    `}`,
  ));
  print.unions.forEach((elem, i) => out.push(
    ``,
    `/** Set union keeping elements unique without re-evaluating either operand. */`,
    `//@ pure`,
    `export function ${helper(`union${i}`)}(a: ${elem}[], b: ${elem}[]): ${elem}[] {`,
    `  return a.concat(b.filter((set_x: ${elem}) => !a.includes(set_x)));`,
    `}`,
  ));
  // Only in the prover's code, which states a type where LemmaScript would not know it (Expected in print.ts).
  print.typings.forEach((type, i) => out.push(
    ``,
    `/** A value of type ${type}, as the prover reads it. */`,
    `//@ pure`,
    `export function ${helper(`typed${i}`)}(x: ${type}): ${type} {`,
    `  return x;`,
    `}`,
  ));
  // Only in the code Node runs, which checks what the proof takes as given (Scope.proof in print.ts).
  if (print.helpers.has("mapNew")) out.push(
    ``,
    `/** A prototype-free map holding the given entries, safe for any string key including \`__proto__\` and \`constructor\`. @throws {never} */`,
    `export function ${helper("mapNew")}<K extends string | number, V>(entries?: readonly (readonly [K, V])[]): Record<K, V> {`,
    `  const m = Object.create(null) as Record<K, V>;`,
    `  if (entries) for (const [k, v] of entries) m[k] = v;`,
    `  return m;`,
    `}`,
  );
  if (print.helpers.has("mapPut")) out.push(
    ``,
    `/** Copy a map with one key set, keeping a null prototype so no key can touch \`Object.prototype\`. @throws {never} */`,
    `export function ${helper("mapPut")}<K extends string | number, V>(m: Record<K, V>, k: NoInfer<K>, v: NoInfer<V>): Record<K, V> {`,
    `  const next = Object.assign(Object.create(null), m) as Record<K, V>;`,
    `  next[k] = v;`,
    `  return next;`,
    `}`,
  );
  if (print.helpers.has("mapHas")) out.push(
    ``,
    `/** Whether a map holds \`k\` as an own key. @throws {never} */`,
    `export function ${helper("mapHas")}<K extends string | number, V>(m: Record<K, V>, k: NoInfer<K>): boolean {`,
    `  return Object.hasOwn(m, k);`,
    `}`,
  );
  if (print.helpers.has("exact")) out.push(
    ``,
    `/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */`,
    `export function ${helper("exact")}(n: number): number {`,
    `  if (!Number.isSafeInteger(n)) throw new RangeError(\`an integer result is \${n}, beyond 2^53, where TypeScript cannot hold it exactly\`);`,
    `  return n === 0 ? 0 : n;`,
    `}`,
  );
  if (print.helpers.has("equal")) out.push(
    ``,
    `/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set).${pureTag} */`,
    `export function ${helper("equal")}(a: unknown, b: unknown): boolean {`,
    `  if (a === b) return true;`,
    `  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;`,
    `  if (Array.isArray(a)) {`,
    `    if (!Array.isArray(b) || a.length !== b.length) return false;`,
    `    for (let i = 0; i < a.length; i++) if (!${helper("equal")}(a[i], b[i])) return false;`,
    `    return true;`,
    `  }`,
    `  if (Array.isArray(b)) return false;`,
    `  const keys = Object.keys(a);`,
    `  return keys.length === Object.keys(b).length`,
    `    && keys.every((k) => Object.hasOwn(b, k) && ${helper("equal")}((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));`,
    `}`,
  );
  // Only in the code Node runs, where a secret is a brand that generated code alone reads and makes (Scope.sealing in print.ts).
  if (print.helpers.has("reveal")) out.push(
    ``,
    `/** What a secret holds, for an operator, or for a place a rule reads it into. */`,
    `function ${helper("reveal")}<T>(x: T): Plain<T> {`,
    `  return x as unknown as Plain<T>;`,
    `}`,
  );
  if (print.helpers.has("conceal")) out.push(
    ``,
    `/** A plain value, put where its secret type is wanted. */`,
    `function ${helper("conceal")}<T>(x: NoInfer<T> | NoInfer<Plain<T>>): T {`,
    `  return x as T;`,
    `}`,
  );
  if (print.helpers.has("nth")) out.push(
    ``,
    `/** An element of a list, which must hold it. */`,
    `export function ${helper("nth")}<T>(xs: T[], i: number): T {`,
    `  if (!(0 <= i && i < xs.length)) throw new RangeError(\`a list of \${xs.length} has no element \${i}\`);`,
    `  return xs[i] as T;`,
    `}`,
  );
  if (print.helpers.has("get")) out.push(
    ``,
    `/** What a map holds for a key, which it must hold. */`,
    `export function ${helper("get")}<K extends string | number, T>(m: Record<K, T>, key: K): T {`,
    `  if (!Object.hasOwn(m, key)) throw new RangeError(\`a map holds nothing for \${key}\`);`,
    `  return m[key] as T;`,
    `}`,
  );
  if (print.helpers.has("quotient")) out.push(
    ``,
    `/** Whole-number division as Quint does it: towards zero. */`,
    `//@ pure`,
    `export function ${helper("quotient")}(a: number, b: number): number {`,
    `  //@ requires b !== 0`,
    ...(print.proof ? [] : [`  if (b === 0) throw new RangeError(\`\${a} cannot be divided by zero\`);`]),
    `  return (a < 0 === b < 0 ? 1 : -1) * Math.floor(Math.abs(a) / Math.abs(b)) + 0;`,
    `}`,
  );
  if (print.helpers.has("remainder")) out.push(
    ``,
    `/** The remainder of that division; it has the sign of the dividend. */`,
    `//@ pure`,
    `export function ${helper("remainder")}(a: number, b: number): number {`,
    `  //@ requires b !== 0`,
    `  return a - b * ${helper("quotient")}(a, b);`,
    `}`,
  );
  if (print.helpers.has("quotientBig")) out.push(
    ``,
    `/** Wide-integer division as Quint does it: truncating towards zero. */`,
    `//@ pure`,
    `export function ${helper("quotientBig")}(a: bigint, b: bigint): bigint {`,
    `  //@ requires b !== 0n`,
    ...(print.proof ? [] : [`  if (b === 0n) throw new RangeError(\`\${a} cannot be divided by zero\`);`]),
    `  return a / b;`,
    `}`,
  );
  if (print.helpers.has("remainderBig")) out.push(
    ``,
    `/** Wide-integer remainder; it takes the sign of the dividend. */`,
    `//@ pure`,
    `export function ${helper("remainderBig")}(a: bigint, b: bigint): bigint {`,
    `  //@ requires b !== 0n`,
    ...(print.proof ? [] : [`  if (b === 0n) throw new RangeError(\`\${a} cannot be divided by zero\`);`]),
    `  return a % b;`,
    `}`,
  );
}
