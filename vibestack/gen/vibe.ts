// The Effect face of a generated module, in VibeLang: gen/<name>.effect.vibe beside gen/<name>.ts. It is read off the
// generated TypeScript itself, so it cannot say anything that module does not.
import { createHash } from "node:crypto";
import { HELPERS } from "./typescript.ts";
import { subsetName } from "./admits.ts";
import { fail, FLAVOR, SET_MARK } from "./types.ts";

/** Helpers the generated module exports for its own use (typescript.ts), and the proof obligation of `initial`. */
const INTERNAL = new RegExp(`^(?:${HELPERS.join("|")})_|^initialHolds$`);
/** The adapter's typed failures. */
const FAILURES = ["Rejected", "NotAnEvent", "NotAState", "NotASender"];
/** What the adapter itself exports for a state machine; a spec that binds one of these cannot have an adapter. */
const OWN = [...FAILURES, "Machine", "machine", "machineOver", "stored", "apply", "decodeEvent", "decodeState", "decodeSender"];
/** The Schemas of a module's types, which an adapter exports under this one name; a spec that declares a type cannot bind it. */
const SCHEMAS = "Schemas";
/** Every name an adapter binds beside a spec's own, which an instance, written into the adapter too, cannot take. */
export const ADAPTER = [...OWN, SCHEMAS, "T"];
/** The adapter's own bindings, under the prefix no spec may use (HELPERS): Effect's Schema module, the runtime every machine shares, and an integer as the generated parsers take one. */
const CODEC = "adapter_codec";
const RUNTIME = "adapter_runtime";
const INT = "adapter_int";
/** What a declaration adds to an integer or a string the spec named (`declaration` in types.ts). */
const NAMED = new RegExp(` & \\{ readonly ${FLAVOR}\\?: "[^"]*" \\}$`);
/** How a declaration opens a secret's brand, before what the secret holds (`declaration` in types.ts). */
const SECRET = /^Secret<"[^"]*", /;
/** A check's brand (`Checked` in machine.ts), by the predicate that gives it and what it checks (typescript.ts). */
const CHECKED = /^Checked<"[^"]*\.([\w$]+)", (.+)>$/;

interface ParsedParam { name: string; type: string }
interface ParsedConst { name: string; type: string; doc: string }
interface ParsedFun { name: string; params: ParsedParam[]; paramsText: string; returnType: string; doc: string }
interface Field { name: string; type: string }
/** A type as gen/<name>.ts declares it: a plain sum (or some variants `of` one, which a predicate narrows to), a record, a sum whose variants carry fields (or `Event`, keyed by `type`), or another name for a type. */
type Shape =
  | { kind: "literals"; values: string[]; of?: string }
  | { kind: "record"; fields: Field[] }
  | { kind: "instance" }
  | { kind: "variants"; key: string; variants: { name: string; fields: Field[] }[] }
  | { kind: "alias"; type: string };
interface Declared { name: string; shape: Shape }
/** A type of another module, as this one's import line names it. */
interface Foreign { module: string; name: string }
interface ParsedModule { types: Declared[]; foreign: string[]; foreignTypes: Map<string, Foreign>; consts: ParsedConst[]; funs: ParsedFun[] }
interface CachedTemplate { readonly beforeKey: string; readonly afterKey?: string }

const TEMPLATE_CACHE_LIMIT = 64;
const templateCache = new Map<string, CachedTemplate>();

function scanUntil(text: string, start: number, stop: (ch: string, next: string) => boolean): number {
  let paren = 0, brace = 0, bracket = 0, angle = 0;
  let quote = "";
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1] ?? "";
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "=" && next === ">") { i++; continue; }
    if (paren === 0 && brace === 0 && bracket === 0 && angle === 0 && stop(ch, next)) return i;
    if (ch === "(") paren++;
    else if (ch === ")") paren--;
    else if (ch === "{") brace++;
    else if (ch === "}") brace--;
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket--;
    else if (ch === "<") angle++;
    else if (ch === ">" && angle > 0) angle--;
  }
  return text.length;
}

function splitTopLevel(text: string, sep: string): string[] {
  const parts: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = scanUntil(text, start, (ch) => ch === sep);
    const piece = text.slice(start, end).trim();
    if (piece) parts.push(piece);
    start = end + 1;
  }
  return parts;
}

function cleanJsDoc(raw: string): string {
  return raw
    .replace(/^\/\*\*/, "")
    .replace(/\*\/$/, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\* ?/, ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function fieldsOf(body: string): Field[] {
  return splitTopLevel(body, ";").map((field) => {
    const colon = scanUntil(field, 0, (ch) => ch === ":");
    return { name: field.slice(0, colon).trim(), type: field.slice(colon + 1).trim() };
  });
}

/** The declaration that starts on `lines[at]`, which `typescript.ts` writes on one line, or as one line for each variant after `=`. */
function declaredAt(lines: string[], at: number): Shape {
  const line = lines[at];
  const record = line.match(/^export interface [\w$]+ \{(.*)\}$/);
  // The interface of an instance of a kind is its value, field by field (gen/kinds.ts): a type to name, never to decode.
  if (record) return record[1].trimStart().startsWith("readonly ") ? { kind: "instance" } : { kind: "record", fields: fieldsOf(record[1]) };
  if (line.endsWith("=")) {
    const variants: { name: string; fields: Field[] }[] = [];
    let key = "tag";
    for (let i = at + 1; i < lines.length && lines[i].startsWith("  | {"); i++) {
      const [first, ...fields] = fieldsOf(lines[i].replace(/^  \| \{/, "").replace(/\};?$/, ""));
      key = first.name;
      variants.push({ name: JSON.parse(first.type) as string, fields });
    }
    return { kind: "variants", key, variants };
  }
  const body = line.slice(line.indexOf("=") + 1).replace(/;$/, "").trim();
  const some = body.match(/^Extract<([\w$]+), (.+)>$/);
  if (some) return { kind: "literals", values: splitTopLevel(some[2], "|").map((part) => JSON.parse(part) as string), of: some[1] };
  const parts = splitTopLevel(body, "|");
  return parts.every((part) => part.startsWith('"')) ? { kind: "literals", values: parts.map((part) => JSON.parse(part) as string) } : { kind: "alias", type: body };
}

function parseGeneratedTs(text: string): ParsedModule {
  const types: Declared[] = [];
  const foreign: string[] = [];
  const foreignTypes = new Map<string, Foreign>();
  const consts: ParsedConst[] = [];
  const funs: ParsedFun[] = [];
  const lines = text.split(/\r?\n/);
  let pendingDoc = "";
  let inJsDoc = false;
  let jsDocLines: string[] = [];

  for (const [at, line] of lines.entries()) {
    if (inJsDoc) {
      jsDocLines.push(line);
      if (line.includes("*/")) {
        inJsDoc = false;
        pendingDoc = cleanJsDoc(jsDocLines.join("\n"));
        jsDocLines = [];
      }
      continue;
    }
    if (line.startsWith("/**")) {
      if (line.includes("*/")) {
        pendingDoc = cleanJsDoc(line);
      } else {
        inJsDoc = true;
        jsDocLines = [line];
      }
      continue;
    }
    if (line.startsWith("//")) continue;
    if (line === "") { pendingDoc = ""; continue; }

    const imp = line.match(/^import \{ (.+) \} from (".+");$/);
    if (imp) {
      const items = splitTopLevel(imp[1], ",").filter((entry) => entry.startsWith("type ")).map((entry) => entry.slice(5).trim());
      if (items.length) foreign.push(`  import type { ${items.join(", ")} } from ${imp[2]}`);
      const module = (JSON.parse(imp[2]) as string).replace(/^\.\//, "").replace(/\.ts$/, "");
      for (const item of items) {
        const [name, alias] = item.split(" as ");
        foreignTypes.set(alias, { module, name });
      }
      pendingDoc = "";
      continue;
    }

    const typeMatch = line.match(/^export (?:type|interface) ([A-Za-z_$][\w$]*)\b/);
    if (typeMatch) {
      types.push({ name: typeMatch[1], shape: declaredAt(lines, at) });
      pendingDoc = "";
      continue;
    }

    const constMatch = line.match(/^export const ([A-Za-z_$][\w$]*):\s*/);
    if (constMatch) {
      const typeStart = constMatch[0].length;
      const eq = scanUntil(line, typeStart, (ch, next) => ch === "=" && next !== "=" && next !== ">");
      consts.push({ name: constMatch[1], type: line.slice(typeStart, eq).trim(), doc: pendingDoc });
      pendingDoc = "";
      continue;
    }

    const funMatch = line.match(/^export function ([A-Za-z_$][\w$]*)\(/);
    if (funMatch) {
      const fnName = funMatch[1];
      if (!INTERNAL.test(fnName)) {
        const paramsStart = funMatch[0].length;
        const paramsEnd = scanUntil(line, paramsStart, (ch) => ch === ")");
        const paramsText = line.slice(paramsStart, paramsEnd);
        const colon = line.indexOf(":", paramsEnd);
        const brace = scanUntil(line, colon + 1, (ch) => ch === "{");
        const returnType = line.slice(colon + 1, brace).trim();
        const params = splitTopLevel(paramsText, ",").map((param) => {
          const idx = scanUntil(param, 0, (ch) => ch === ":");
          return { name: param.slice(0, idx).trim(), type: param.slice(idx + 1).trim() };
        });
        funs.push({ name: fnName, params, paramsText, returnType, doc: pendingDoc });
      }
      pendingDoc = "";
      continue;
    }

    if (!line.startsWith(" ")) pendingDoc = "";
  }

  return { types, foreign, foreignTypes, consts, funs };
}

/**
 * The Schema of each type gen/<name>.ts declares, as `Schemas.<Type>`: what the generated parsers accept of a value of
 * that type (a whole number TypeScript holds exactly, a set that holds nothing twice, a map under the keys the
 * generated state stores), so that a shell decodes, encodes and generates one without restating the type. Each is
 * typed by the declaration it was read from, so the two cannot differ and still compile.
 */
function schemaLines(name: string, declared: Declared[], foreignTypes: Map<string, Foreign>): string[] {
  const types = declared.filter((d) => d.shape.kind !== "instance");
  if (!types.length) return [];
  const local = new Map(types.map((d) => [d.name, d]));
  const modules = new Set<string>();
  const own = (type: string) => `adapter_schema_${type}`;
  const named = (type: string): string => {
    if (local.has(type)) return own(type);
    const from = foreignTypes.get(type) ?? fail(`internal: gen/${name}.ts names the type ${type}, which it neither declares nor imports`);
    modules.add(from.module);
    return `adapter_schemas_${from.module}.${from.name}`;
  };
  /** The variants of a plain sum this module declares, under any of its names; undefined for a type of another module. */
  const variantsOf = (type: string): string[] | undefined => {
    const shape = local.get(type)?.shape;
    return shape?.kind === "literals" ? shape.values : shape?.kind === "alias" ? variantsOf(shape.type) : undefined;
  };
  const keyed = (pattern: string, value: string) =>
    `${CODEC}.Record(${CODEC}.String, ${value}).check(${CODEC}.makeFilter((held) => Object.keys(held).every((k) => ${pattern}.test(k)))).pipe(${CODEC}.decodeTo(${CODEC}.Record(${CODEC}.String.check(${CODEC}.isPattern(${pattern})), ${value})))`;
  const of = (type: string): string => {
    const t = type.trim().replace(NAMED, "");
    if (t === "number") return INT;
    if (t === "boolean") return `${CODEC}.Boolean`;
    if (t === "string") return `${CODEC}.String`;
    if (t.endsWith("[]")) {
      const inner = t.slice(0, -2).trim();
      return inner.startsWith(SET_MARK) && !inner.endsWith("[]")
        ? `${CODEC}.mutable(${CODEC}.UniqueArray(${of(inner.slice(SET_MARK.length))}))`
        : `${CODEC}.mutable(${CODEC}.Array(${of(inner)}))`;
    }
    const map = t.match(/^Record<(.*)>$/);
    if (!map) return named(t);
    const [key, held] = splitTopLevel(map[1], ",");
    const value = of(held);
    // A string key is stored with "$" in front, and an integer key as its digits: fifteen of them are always exact.
    if (key === "string") return keyed("/^\\$/", value);
    if (key === "number") return keyed("/^(?:0|-?[1-9][0-9]{0,14})$/", value);
    // A map need not hold every variant, though its generated type lists them all, so its Schema is typed by its use.
    const variants = variantsOf(key);
    if (variants) return `(${keyed(`/^(?:${variants.join("|")})$/`, value)} as ${CODEC}.Codec<any>)`;
    const keySchema = named(key);
    return `(${CODEC}.Record(${CODEC}.String, ${value}).check(${CODEC}.makeFilter((held) => Object.keys(held).every((k) => ${CODEC}.is(${keySchema})(k)))).pipe(${CODEC}.decodeTo(${CODEC}.Record(${keySchema} as any, ${CODEC}.optionalKey(${value})))) as unknown as ${CODEC}.Codec<any>)`;
  };
  const struct = (fields: Field[], tagged: string[] = []) => `${CODEC}.Struct({ ${[...tagged, ...fields.map((f) => `${f.name}: ${of(f.type)}`)].join(", ")} })`;
  /** What a secret holds, spelled on one line (`declaration` in types.ts): a record, variants, literals or another type. */
  const held = (body: string): string => {
    const parts = splitTopLevel(body, "|");
    if (parts.every((part) => part.startsWith('"'))) return `${CODEC}.Literals(${JSON.stringify(parts.map((part) => JSON.parse(part) as string))})`;
    if (!parts.every((part) => part.startsWith("{"))) return of(body);
    const structs = parts.map((part) => fieldsOf(part.slice(1, -1))).map((fields) => (parts.length > 1 ? struct(fields.slice(1), [`${fields[0].name}: ${CODEC}.Literal(${fields[0].type})`]) : struct(fields)));
    return parts.length > 1 ? `${CODEC}.Union([${structs.join(", ")}])` : structs[0];
  };
  // A secret decodes into its brand, and encodes into nothing plainer: only its declassify functions let it out. A
  // check's decodes what its predicate holds of, and refuses the rest.
  const checked = (type: string) => type.match(CHECKED);
  const schema = ({ name: type, shape }: Declared): string =>
    shape.kind === "literals" ? `${CODEC}.Literals(${JSON.stringify(shape.values)})`
    : shape.kind === "alias" && checked(shape.type) ? `(${of(checked(shape.type)![2])}.check(${CODEC}.makeFilter((held) => ${checked(shape.type)![1]}(held))) as unknown as ${CODEC}.Codec<T.${type}>)`
    : shape.kind === "record" ? struct(shape.fields)
    : shape.kind === "alias" && SECRET.test(shape.type) ? `(${held(shape.type.replace(SECRET, "").slice(0, -1))} as unknown as ${CODEC}.Codec<T.${type}>)`
    : shape.kind === "alias" ? of(shape.type)
    : shape.kind === "instance" ? fail(`internal: ${name} has no Schema for an instance`)
    : `${CODEC}.Union([${shape.variants.map((v) => struct(v.fields, [`${shape.key}: ${CODEC}.Literal(${JSON.stringify(v.name)})`])).join(", ")}])`;
  // A constant is defined after those it mentions; no type of a spec can mention itself.
  const ordered: Declared[] = [];
  const placed = new Set<string>();
  const mentioned = ({ shape }: Declared): string[] =>
    (shape.kind === "record" ? shape.fields : shape.kind === "variants" ? shape.variants.flatMap((v) => v.fields) : shape.kind === "alias" ? [{ type: shape.type }] : [])
      .flatMap((f) => f.type.match(/[A-Za-z_$][\w$]*/g) ?? []);
  const place = (d: Declared) => {
    if (placed.has(d.name)) return;
    placed.add(d.name);
    for (const other of mentioned(d)) if (local.has(other)) place(local.get(other)!);
    ordered.push(d);
  };
  types.forEach(place);
  const constants = ordered.map((d) => `const ${own(d.name)}: ${CODEC}.Codec<T.${d.name}> = ${schema(d)}`);
  return [
    `import * as ${CODEC} from "effect/Schema"`,
    ...[...modules].sort().map((m) => `import { ${SCHEMAS} as adapter_schemas_${m} } from "./${m}.effect.vibe"`),
    ``,
    `const ${INT} = ${CODEC}.Int.check(${CODEC}.isBetween({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }))`,
    ...constants,
    `/**`,
    ` * A Schema for each type of gen/${name}.ts, by the type's name: a value of that type as \`parseEvent\` and \`parseState\``,
    ` * take one (whole numbers held exactly, sets that hold nothing twice), to decode, encode or generate. A state also`,
    ` * satisfies every \`always\` rule, which only \`decodeState\` checks.`,
    ` */`,
    `export const ${SCHEMAS} = { ${types.map((d) => `${d.name}: ${own(d.name)}`).join(", ")} }`,
    ``,
  ];
}

function snapshotHelperLines(name: string): string[] {
  const freeze = `snapshot_${name}`;
  const capture = `snapshot_in_${name}`;
  const frozenSet = `snapshot_frozen_${name}`;
  const copyHelper = `snapshot_copy_${name}`;
  const cacheSet = `snapshot_cache_set_${name}`;
  return [
    `  const ${frozenSet} = new WeakSet<object>()`,
    `  /** @throws {never} */`,
    `  export function ${freeze}<A>(value: A): A {`,
    `    if (value === null || typeof value !== "object" || ${frozenSet}.has(value)) return value`,
    `    if (!Object.isFrozen(value)) Object.freeze(value)`,
    `    ${frozenSet}.add(value)`,
    `    if (Array.isArray(value)) {`,
    `      for (let i = 0; i < value.length; i++) ${freeze}(value[i])`,
    `    } else {`,
    `      for (const key of Object.keys(value)) ${freeze}((value as Record<string, unknown>)[key])`,
    `    }`,
    `    return value`,
    `  }`,
    `  function ${copyHelper}(value: unknown, seen: WeakMap<object, unknown>): unknown {`,
    `    if (value === null || typeof value !== "object" || ${frozenSet}.has(value)) return value`,
    `    const existing = seen.get(value)`,
    `    if (existing !== undefined) return existing`,
    `    if (Array.isArray(value)) {`,
    `      const copy: unknown[] = new Array(value.length)`,
    `      seen.set(value, copy)`,
    `      for (let i = 0; i < value.length; i++) copy[i] = ${copyHelper}(value[i], seen)`,
    `      Object.freeze(copy)`,
    `      ${frozenSet}.add(copy)`,
    `      return copy`,
    `    }`,
    `    const copy: Record<string, unknown> = {}`,
    `    seen.set(value, copy)`,
    `    for (const key of Object.keys(value)) {`,
    `      const item = ${copyHelper}((value as Record<string, unknown>)[key], seen)`,
    `      if (key === "__proto__") Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true })`,
    `      else copy[key] = item`,
    `    }`,
    `    Object.freeze(copy)`,
    `    ${frozenSet}.add(copy)`,
    `    return copy`,
    `  }`,
    `  /** @throws {never} */`,
    `  export function ${capture}<A>(value: A): A {`,
    `    if (value === null || typeof value !== "object" || ${frozenSet}.has(value)) return value`,
    `    if (!Array.isArray(value)) {`,
    `      const keys = Object.keys(value)`,
    `      let flat = true`,
    `      for (let i = 0; i < keys.length; i++) {`,
    `        const item = (value as Record<string, unknown>)[keys[i]]`,
    `        if (item !== null && typeof item === "object" && !${frozenSet}.has(item)) { flat = false; break }`,
    `      }`,
    `      if (flat) {`,
    `        const copy: Record<string, unknown> = {}`,
    `        for (let i = 0; i < keys.length; i++) {`,
    `          const key = keys[i]`,
    `          const item = (value as Record<string, unknown>)[key]`,
    `          if (key === "__proto__") Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true })`,
    `          else copy[key] = item`,
    `        }`,
    `        Object.freeze(copy)`,
    `        ${frozenSet}.add(copy)`,
    `        return copy as A`,
    `      }`,
    `    }`,
    `    return ${copyHelper}(value, new WeakMap()) as A`,
    `  }`,
    `  /** @throws {never} */`,
    `  export function ${cacheSet}<S>(cache: Map<string, { readonly raw: string; readonly state: S }>, key: string, raw: string, state: S): void {`,
    `    cache.delete(key)`,
    `    cache.set(key, { raw, state })`,
    `    if (cache.size > 128) {`,
    `      const oldest = cache.keys().next().value`,
    `      if (oldest !== undefined) cache.delete(oldest)`,
    `    }`,
    `  }`,
  ];
}

function buildTemplate(name: string, source: string, text: string): CachedTemplate {
  const { types: declared, foreign, foreignTypes, consts: constants, funs } = parseGeneratedTs(text);
  const types = declared.map((d) => d.name);
  // An instance of a kind is exported bound to the Schema of its input, the events of its machine and its package's filers (`Bound`), not bare.
  const isInstance = (c: ParsedConst) => declared.find((d) => d.name === c.type)?.shape.kind === "instance";
  const instances = constants.filter(isInstance);
  const consts = constants.filter((c) => !isInstance(c));
  const held = (c: ParsedConst) => `adapter_instance_${c.name}`;
  const doc = (said: string) => `  /** ${said ? `${said} ` : ""}@throws {never} */`;
  // A predicate on a sum tells the compiler what it tells the reader: which variants are left where it holds.
  const narrowed = (f: ParsedFun) => {
    const some = f.params.length === 1 && f.returnType === "boolean" ? declared.find((d) => d.name === subsetName(f.name, f.params[0].type)) : undefined;
    return some?.shape.kind === "literals" && some.shape.of === f.params[0].type ? `${f.params[0].name} is ${some.name}` : f.returnType;
  };
  const wrapper = (f: ParsedFun) =>
    `${doc(f.doc)}\n  export function ${f.name}(${f.paramsText}): ${narrowed(f)} { return M.${f.name}(${f.params.map((p) => p.name).join(", ")}) }`;
  const names = [...consts.map((c) => c.name), ...funs.map((f) => f.name)];
  const freeze = `snapshot_${name}`;
  const capture = `snapshot_in_${name}`;
  const storedCache = `snapshot_cache_${name}`;
  const cacheSet = `snapshot_cache_set_${name}`;
  const prove = `adapter_prove_${name}`;
  const step = funs.find((f) => f.name === "step");
  const body = names.length || instances.length ? [
    `module pure {`,
    `  import * as M from "./${name}.ts"`,
    ...(step ? [`  import * as ${RUNTIME} from "./_machine.ts"`] : []),
    ...(types.length ? [`  import type { ${types.join(", ")} } from "./${name}.ts"`] : []),
    ...foreign,
    ...consts.map((c) => `${doc(c.doc)}\n  export const ${c.name}: ${c.type} = M.${c.name}`),
    ...instances.map((c) => `  /** @throws {never} */\n  export const ${held(c)}: ${c.type} = M.${c.name}`),
    ...funs.map(wrapper),
    ...(step ? [
      ...snapshotHelperLines(name),
      `  /** @throws {never} */`,
      `  export function ${prove}<A, B extends { readonly type: string }>(state: A, event: B): ${RUNTIME}.Proven<A, ${JSON.stringify(name)}, B> { return ${RUNTIME}.prove(${JSON.stringify(name)}, state, event) }`,
    ] : []),
    `}`,
    `import { ${[...names, ...instances.map(held), ...step ? [freeze, capture, cacheSet, prove] : []].join(", ")} } from pure`,
    ...(names.length ? [`export { ${names.join(", ")} }`] : []),
  ] : [];
  const inputOf = (c: ParsedConst) => (declared.some((d) => d.name === `${c.type}Input` && d.shape.kind !== "instance") ? `adapter_schema_${c.type}Input` : undefined);
  const bound = instances.flatMap((c) => [
    `/** ${c.doc ? `${c.doc} ` : ""}The instance, the Schema of its input, as a type the events of its machine, and this package's filers of its receipts, for its kind's lowering. */`,
    `export const ${c.name}: ${RUNTIME}.Bound<T.${c.type}, ${inputOf(c) ? `typeof ${inputOf(c)}` : "undefined"}, ${step ? "T.Event" : "never"}, ${JSON.stringify(name)}> = { instance: ${held(c)}, input: ${inputOf(c) ?? "undefined"}, receipt: (effect, proof) => ${RUNTIME}.fileReceipt(${JSON.stringify(name)}, effect, proof), debt: (effect) => ${RUNTIME}.fileDebt(${JSON.stringify(name)}, effect) }`,
  ]);
  // `T` is how the adapter names the module's types beside the definitions it brings in under their own names.
  const reserved = (step ? [...OWN, SCHEMAS] : types.length ? [SCHEMAS] : []).find((n) => names.includes(n) || types.includes(n)) ?? (types.length && names.includes("T") ? "T" : undefined);
  if (reserved) fail(`${source}: \`${reserved}\` is a name of the generated Effect adapter (gen/${name}.effect.vibe); name the definition otherwise`);
  const out = [
    `// GENERATED from ${source} by vibestack/spec.ts. Do not edit: change the spec and run \`pnpm gen\`.`,
    `// gen/${name}.ts for Effect code: its definitions as functions that throw nothing${types.length ? ", a Schema for each of its types" : ""}${step ? ", and its state machine as typed failures and a service" : ""}.`,
    `export type * from "./${name}.ts"`,
    ...(types.length ? [`import type * as T from "./${name}.ts"`] : []),
    ...(step || instances.length ? [`import ${instances.length ? "" : "type "}* as ${RUNTIME} from "./_machine.ts"`] : []),
    ``,
    ...body,
    ...schemaLines(name, declared, foreignTypes),
    ...bound,
    ...(bound.length ? [``] : []),
  ];
  if (!step) return { beforeKey: [...out, ``].join("\n") };

  const typed = (typeText: string, otherwise: string) => (types.includes(typeText) ? `T.${typeText}` : otherwise);
  const state = typed(step.params[0].type, "Parameters<typeof step>[0]");
  const stepped = typed(step.returnType, "ReturnType<typeof step>");
  const sender = step.params[2] && typed(step.params[2].type, "Parameters<typeof step>[2]");
  const emits = step.returnType !== step.params[0].type;
  // Who sent an event is what the host's sign-in established (`Sender`), never a value parsed from what was sent; and,
  // where the module lists who each guard can admit, one of those for the event's transition.
  const admitted = consts.some((c) => c.name === "admits");
  const signed = (event: string) => (sender ? `, by: ${RUNTIME}.Sender<${admitted ? `(typeof admits)[${event}["type"]][number]` : sender}>` : "");
  const by = signed("E");
  const passed = sender ? ", by" : "";
  const guard = `, isCurrent?: (state: ${state}) => boolean`;
  // What an accepted event leads to is also the proof that it was accepted, for a receipt to be filed from.
  const proven = (event: string) => `${RUNTIME}.Proven<${stepped}, ${JSON.stringify(name)}, ${event}>`;
  const beforeKey = [
    ...out,
    `import * as KeyValueStore from "effect/persistence/KeyValueStore"`,
    `import { PreventSchedulerYield } from "effect/References"`,
    ``,
    `/** The rules do not allow this event in this state${sender ? " from this sender" : ""}. */`,
    `export error Rejected { event: T.Event; state: ${state}${sender ? `; by: ${sender}` : ""} }`,
    `/** An untrusted value that is not an event. */`,
    `export error NotAnEvent { input: unknown }`,
    `/** An untrusted value that is not a state satisfying every \`always\` rule. */`,
    `export error NotAState { input: unknown }`,
    ...(sender ? [`/** An untrusted value that is not a sender. */`, `export error NotASender { input: unknown }`] : []),
    ``,
    `/** \`parseEvent\`, failing where it returns undefined. */`,
    `export effect function decodeEvent(input: unknown): T.Event!NotAnEvent {`,
    `  const event = parseEvent(input)`,
    `  if (event === undefined) throw new NotAnEvent({ input })`,
    `  return ${freeze}(event)`,
    `}`,
    ``,
    `/** \`parseState\`, failing where it returns undefined. */`,
    `export effect function decodeState(input: unknown): ${state}!NotAState {`,
    `  const parsed = parseState(input)`,
    `  if (parsed === undefined) throw new NotAState({ input })`,
    `  return ${freeze}(parsed)`,
    `}`,
    ...(sender ? [
      ``,
      `/** \`parseSender\`, failing where it returns undefined. */`,
      `export effect function decodeSender(input: unknown): ${sender}!NotASender {`,
      `  const parsed = parseSender(input)`,
      `  if (parsed === undefined) throw new NotASender({ input })`,
      `  return ${freeze}(parsed)`,
      `}`,
    ] : []),
    ``,
    `/** \`step\`, failing where \`enabled\` refuses the event instead of leaving the state unchanged. What it returns proves the event was accepted. */`,
    `export effect function apply<E extends T.Event>(current: ${state}, event: E${by}): ${proven("E")}!Rejected {`,
    `  if (!enabled(current, event${passed})) throw new Rejected({ event, state: current${passed} })`,
    `  return ${prove}(step(current, event${passed}), event)`,
    `}`,
    ``,
    `/** The state, and the one way to change it: an event the rules allow, applied before the next is looked at. */`,
    `export service Machine {`,
    `  static readonly key = `,
  ].join("\n");
  const afterKey = [
    ``,
    `  /** The state the Machine was made with, or the last one an event sent to it led to; then each one an event sent to it leads to. */`,
    `  readonly changes: Stream.Stream<${state}>`,
    `  /** The state as it is kept now. */`,
    `  get(): ${state}!!`,
    `  /** An event already parsed. An optional source check runs under the writer immediately before saving. A value from outside goes through \`receive\`. */`,
    `  send<E extends T.Event>(event: E${by}${guard}): ${proven("E")}!Rejected`,
    `  receive(input: unknown${signed("T.Event")}): ${proven("T.Event")}!(NotAnEvent | Rejected)`,
    `}`,
    ``,
    `effect function snapshot_machine_${name}<E>(load: () => ${state}!E, keep: (next: ${state}) => void!!, peek: () => ${state}!E): Machine.Shape!E {`,
    `  const shown = try SubscriptionRef.make(${capture}(try load()))`,
    `  effect function send<E extends T.Event>(event: E${by}${guard}): ${proven("E")}!Rejected {`,
    `    const input = ${capture}({ event${passed} })`,
    `    uninterruptible {`,
    `      return try SubscriptionRef.modifyEffect(shown, effect () => {`,
    `        const current = ${capture}(try orDie(load()))`,
    // What is kept is what the transition returned, so that an event that changes nothing keeps the state's identity
    // for a store and a page that compare it; the proof, which may be a copy (machine.ts, \`prove\`), goes to the caller alone.
    `        if (!enabled(current, input.event${sender ? ", input.by" : ""})) throw new Rejected({ ...input, state: current })`,
    `        const next = ${freeze}(step(current, input.event${sender ? ", input.by" : ""}))`,
    `        const nextState = ${emits ? "next.state" : "next"}`,
    `        const save = effect {`,
    `          if (isCurrent && !isCurrent(current)) throw new Rejected({ ...input, state: current })`,
    `          try keep(nextState)`,
    `        }`,
    `        try (isCurrent ? Effect.provideService(save, PreventSchedulerYield, true) : save)`,
    `        return [${freeze}(${prove}(next, input.event)), nextState] as const`,
    `      })`,
    `    }`,
    `  }`,
    `  return {`,
    `    changes: SubscriptionRef.changes(shown),`,
    `    effect get() { return ${capture}(try orDie(peek())) },`,
    `    send,`,
    `    effect receive(input: unknown${signed("T.Event")}) { return try send(try decodeEvent(input)${passed}) }`,
    `  }`,
    `}`,
    ``,
    `/**`,
    ` * A Machine over a state kept elsewhere: \`load\` reads it and \`keep\` writes it. Each event is applied to what \`load\``,
    ` * reads when it is sent, so that a state another writer kept since is stepped from, never written over, and the state`,
    ` * it leads to goes to \`keep\` before \`send\` returns. It fails as the first \`load\` does; where a later \`load\` fails`,
    ` * or \`keep\` dies, \`send\` dies and the state stays as it was. It never shares a state with its callers.`,
    ` */`,
    `export effect function machineOver<E>(load: () => ${state}!E, keep: (next: ${state}) => void!!): Machine.Shape!E {`,
    `  return try snapshot_machine_${name}(load, keep, load)`,
    `}`,
    ``,
    `/** A Machine in memory, from \`initial\` or a state \`decodeState\` returned. */`,
    `export function machine(start: ${state} = initial) {`,
    `  return Layer.effect(Machine, effect {`,
    `    const kept = try Ref.make(start === initial ? ${freeze}(start) : ${capture}(start))`,
    `    return try machineOver(() => Ref.get(kept), (next) => Ref.set(kept, next))`,
    `  })`,
    `}`,
    ``,
    `const ${storedCache} = new WeakMap<object, Map<string, { readonly raw: string; readonly state: ${state} }>>()`,
    ``,
    `/**`,
    ` * A Machine kept in the KeyValueStore under \`key\`, as JSON: each event is applied to what is stored there when it`,
    ` * is sent, read through \`decodeState\`, or to \`start\` where nothing is, so that a state another page or program`,
    ` * stored since is stepped from, never written over. What is stored and is not a state fails the layer with NotAState,`,
    ` * and a later \`send\` dies on it, so that it is never written over either. Each state an event leads to is stored`,
    ` * before \`send\` returns: where the store does not take it, \`send\` dies and the state stays as it was.`,
    ` */`,
    `export function stored(key: string, start: ${state} = initial) {`,
    `  return Layer.effect(Machine, effect {`,
    `    const store = try KeyValueStore.KeyValueStore`,
    `    const fallback = start === initial ? ${freeze}(start) : ${capture}(start)`,
    `    let entries = ${storedCache}.get(store)`,
    `    if (entries === undefined) {`,
    `      entries = new Map()`,
    `      ${storedCache}.set(store, entries)`,
    `    }`,
    `    const cache = entries`,
    `    let loadedRaw: string | undefined = undefined`,
    `    effect function readEntry() {`,
    `      const found = try store.get(key)`,
    `      if (found === undefined) {`,
    `        cache.delete(key)`,
    `        return { raw: undefined as string | undefined, state: fallback }`,
    `      }`,
    `      const cached = cache.get(key)`,
    `      if (cached !== undefined && cached.raw === found) {`,
    `        ${cacheSet}(cache, key, found, cached.state)`,
    `        return { raw: found as string | undefined, state: cached.state }`,
    `      }`,
    `      cache.delete(key)`,
    `      const decoded = try decodeState(try Effect.try({ try: () => JSON.parse(found) as unknown, catch: () => new NotAState({ input: found }) }))`,
    `      ${cacheSet}(cache, key, found, decoded)`,
    `      return { raw: found as string | undefined, state: decoded }`,
    `    }`,
    `    effect function load() {`,
    `      const entry = try readEntry()`,
    `      loadedRaw = entry.raw`,
    `      return entry.state`,
    `    }`,
    `    effect function peek() {`,
    `      return (try readEntry()).state`,
    `    }`,
    `    effect function keep(next: ${state}) {`,
    `      const cached = cache.get(key)`,
    `      if (loadedRaw !== undefined && cached !== undefined && cached.raw === loadedRaw && Object.is(cached.state, next)) return`,
    `      const raw = JSON.stringify(next)`,
    `      if (loadedRaw !== undefined && loadedRaw === raw) {`,
    `        ${cacheSet}(cache, key, raw, next)`,
    `        return`,
    `      }`,
    `      try orDie(store.set(key, raw))`,
    `      loadedRaw = raw`,
    `      ${cacheSet}(cache, key, raw, next)`,
    `    }`,
    `    return try snapshot_machine_${name}(load, keep, peek)`,
    `  })`,
    `}`,
    ``,
  ].join("\n");
  return { beforeKey, afterKey };
}

/**
 * `text` is gen/<name>.ts. Every constant and function comes back under its own name from a TypeScript `module` body,
 * the one place a `.vibe` file states what a function throws: effect code may then call them bare. They throw nothing
 * the program should handle: the one exception generated code raises, a RangeError past 2^53, is a defect.
 * A state machine also gets typed failures for what `parseEvent`, `parseState` and `enabled` refuse, and a `Machine`
 * service that applies one event at a time to the state where it is kept: in memory (`machine`), in a store
 * (`stored`) or wherever the shell loads and keeps it (`machineOver`).
 */
export function effectAdapter(name: string, source: string, text: string, namespace: string): string {
  const cacheKey = createHash("sha256").update(name).update("\0").update(source).update("\0").update(text).digest("hex");
  let entry = templateCache.get(cacheKey);
  if (entry === undefined) {
    entry = buildTemplate(name, source, text);
    if (templateCache.size >= TEMPLATE_CACHE_LIMIT) {
      const oldest = templateCache.keys().next().value;
      if (oldest !== undefined) templateCache.delete(oldest);
    }
    templateCache.set(cacheKey, entry);
  }
  return entry.afterKey === undefined
    ? entry.beforeKey
    : `${entry.beforeKey}${JSON.stringify(`${namespace}/${source}#Machine`)}${entry.afterKey}`;
}
