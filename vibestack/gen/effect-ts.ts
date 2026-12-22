import { createHash } from "node:crypto";
import type { Held } from "../kinds.ts";
import { subsetName } from "./admits.ts";
import { HELPERS } from "./typescript.ts";
import { fail, FLAVOR, SET_MARK } from "./types.ts";

export const INTERNAL = new RegExp(`^(?:${HELPERS.join("|")})_|^initialHolds$`);
export const FAILURES = ["Rejected", "NotAnEvent", "NotAState", "NotASender"] as const;
const OWN = [...FAILURES, "Machine", "machine", "machineOver", "stored", "apply", "decodeEvent", "decodeState", "decodeSender"] as const;
const SCHEMAS = "Schemas";
const STANDARD_SCHEMAS = "StandardSchemas";
const STANDARD_JSON_SCHEMAS = "StandardJsonSchemas";
export const ADAPTER = [...OWN, SCHEMAS, STANDARD_SCHEMAS, STANDARD_JSON_SCHEMAS, "T"];

const CODEC = "adapter_codec";
const TRANSFORM = "adapter_transform";
const RUNTIME = "adapter_runtime";
const INT = "adapter_int";
const BIGINT = "adapter_bigint";
const NULL_PROTO = "adapter_null_proto";
const MAP_CODEC = "adapter_map";

const NAMED = new RegExp(` & \\{ readonly ${FLAVOR}\\?: "([^"]*)" \\}$`);
const SECRET = /^Secret<"[^"]*", /;
const CHECKED = /^Checked<"[^"]*\.([\w$]+)", (.+)>$/;

const WIDE_BOUNDS: Record<string, { readonly min: string; readonly max: string }> = {
  "num.I64": { min: "-9223372036854775808n", max: "9223372036854775807n" },
  "num.U64": { min: "0n", max: "18446744073709551615n" },
  "num.I128": { min: "-170141183460469231731687303715884105728n", max: "170141183460469231731687303715884105727n" },
  "num.U128": { min: "0n", max: "340282366920938463463374607431768211455n" },
  "num.I256": { min: "-57896044618658097711785492504343953926634992332820282019728792003956564819968n", max: "57896044618658097711785492504343953926634992332820282019728792003956564819967n" },
  "num.U256": { min: "0n", max: "115792089237316195423570985008687907853269984665640564039457584007913129639935n" },
};

export interface ParsedParam { name: string; type: string }
export interface ParsedConst { name: string; type: string; doc: string }
export interface ParsedFun { name: string; params: ParsedParam[]; paramsText: string; returnType: string; doc: string }
export interface Field { name: string; type: string }
export type Shape =
  | { kind: "literals"; values: string[]; of?: string }
  | { kind: "record"; fields: Field[] }
  | { kind: "instance" }
  | { kind: "variants"; key: string; variants: { name: string; fields: Field[] }[] }
  | { kind: "alias"; type: string };
export interface Declared { name: string; shape: Shape }
export interface Foreign { module: string; name: string }
export interface ParsedModule {
  types: Declared[];
  foreign: string[];
  foreignTypes: Map<string, Foreign>;
  consts: ParsedConst[];
  funs: ParsedFun[];
}

export interface EffectAdapterOptions {
  foreignSuffix?: string;
  foreignPrefix?: string;
}

interface CachedTemplate { readonly beforeKey: string; readonly afterKey?: string }

const TEMPLATE_CACHE_LIMIT = 64;
const templateCache = new Map<string, CachedTemplate>();

// eslint-disable-next-line no-control-regex
export function adapterText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// Generated-module literals are treated as identifiers: a spelling variant
// inside a type union names the same literal, so source scanning strips
// deceptive invisibles everywhere (ZWNJ/ZWJ and selectors preserved).
export function adapterSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "")
}

/** A source path is not an identifier: deceptive invisibles are
 * stripped, but load-bearing ZWNJ/ZWJ and variation selectors (an
 * emoji sequence in a directory name) and inner spacing survive, so
 * the generated import still points at the real path. */
export function adapterPath(value: string): string {
  return adapterSource(value).trim();
}

const ADAPTER_FIELDS = new Set(["name", "type", "kind", "source", "namespace"]);

export function adapterValue(value: unknown, seen: WeakMap<object, unknown> = new WeakMap(), field?: string): unknown {
  // Keys read however they are spelled; only the identifier fields above
  // are canonicalised as values, every other string round-trips verbatim
  // (whitespace, line breaks, ZWNJ/ZWJ included). Non-plain values pass
  // through, cycles/shared references stay shared via the memo, colliding
  // keys keep the first value, and __proto__ lands as an own property.
  if (typeof value === "string") return field !== undefined && ADAPTER_FIELDS.has(field) ? adapterText(value) : value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return seen.get(value);
    const items: unknown[] = [];
    seen.set(value, items);
    for (const item of value) items.push(adapterValue(item, seen, field));
    return items;
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return seen.get(value);
    const plain: Record<string, unknown> = {};
    seen.set(value, plain);
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const name = adapterText(key);
      if (Object.hasOwn(plain, name)) continue;
      Object.defineProperty(plain, name, { value: adapterValue(item, seen, name), enumerable: true, writable: true, configurable: true });
    }
    return plain;
  }
  return value;
}

export function adapterName(value: unknown): string {
  return typeof value === "string" ? adapterText(value) : ""
}

export function scanUntil(text: string, start: number, stop: (ch: string, next: string) => boolean): number {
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

export function splitTopLevel(text: string, sep: string): string[] {
  text = adapterSource(text);
  sep = adapterSource(sep);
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

function declaredAt(lines: string[], at: number): Shape {
  const line = lines[at];
  const record = line.match(/^export interface [\w$]+ \{(.*)\}$/);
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

export function parseGeneratedTs(text: string): ParsedModule {
  text = adapterSource(text);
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
      if (items.length) foreign.push(`import type { ${items.join(", ")} } from ${imp[2]};`);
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

export function schemaLines(
  name: string,
  declared: Declared[],
  foreignTypes: Map<string, Foreign>,
  options: EffectAdapterOptions = {},
): { lines: string[]; hasBigInt: boolean } {
  name = adapterText(name);
  declared = adapterValue(declared) as Declared[];
  foreignTypes = new Map([...foreignTypes.entries()].map(([key, value]) => [adapterText(key), adapterValue(value) as Foreign]));
  options = adapterValue(options) as EffectAdapterOptions;
  const foreignSuffix = options.foreignSuffix ?? ".effect.ts";
  const foreignPrefix = options.foreignPrefix ?? "";
  const types = declared.filter((d) => d.shape.kind !== "instance");
  if (!types.length) return { lines: [], hasBigInt: false };
  const local = new Map(types.map((d) => [d.name, d]));
  const modules = new Set<string>();
  let usesInt = false;
  let usesBigInt = false;
  let usesMap = false;

  const own = (type: string) => `adapter_schema_${type}`;
  const named = (type: string): string => {
    if (local.has(type)) return own(type);
    const from = foreignTypes.get(type) ?? fail(`internal: gen/${name}.ts names the type ${type}, which it neither declares nor imports`);
    modules.add(from.module);
    return `adapter_schemas_${from.module}.${from.name}`;
  };
  const variantsOf = (type: string): string[] | undefined => {
    const shape = local.get(type)?.shape;
    return shape?.kind === "literals" ? shape.values : shape?.kind === "alias" ? variantsOf(shape.type) : undefined;
  };
  const bigintCodec = (flavor?: string): string => {
    usesBigInt = true;
    const bounds = flavor ? WIDE_BOUNDS[flavor] : undefined;
    if (!bounds) return BIGINT;
    return `${CODEC}.String.check(${CODEC}.isPattern(/^(?:0|-?[1-9][0-9]*)$/)).pipe(${CODEC}.decodeTo(${CODEC}.BigInt.check(${CODEC}.isBetweenBigInt({ minimum: ${bounds.min}, maximum: ${bounds.max} })), ${TRANSFORM}.transform({ decode: (s) => BigInt(s), encode: (n) => n.toString() })))`;
  };
  const of = (type: string): string => {
    const trimmed = type.trim();
    const flavor = trimmed.match(NAMED)?.[1];
    const t = trimmed.replace(NAMED, "");
    if (t === "number") {
      usesInt = true;
      return INT;
    }
    if (t === "bigint") return bigintCodec(flavor);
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
    usesMap = true;
    const [key, held] = splitTopLevel(map[1], ",");
    const value = of(held);
    if (key === "string") return `${MAP_CODEC}(${CODEC}.String, ${value})`;
    if (key === "number") return `(${MAP_CODEC}(${CODEC}.String.check(${CODEC}.isPattern(/^(?:0|-?[1-9][0-9]{0,14})$/)), ${value}) as unknown as ${CODEC}.Codec<any>)`;
    if (key === "bigint") return `(${MAP_CODEC}(${CODEC}.String.check(${CODEC}.isPattern(/^(?:0|-?[1-9][0-9]*)$/)), ${value}) as unknown as ${CODEC}.Codec<any>)`;
    const variants = variantsOf(key);
    if (variants) return `(${MAP_CODEC}(${CODEC}.String.check(${CODEC}.isPattern(/^(?:${variants.join("|")})$/)), ${value}) as unknown as ${CODEC}.Codec<any>)`;
    const keySchema = named(key);
    return `(${MAP_CODEC}(${CODEC}.String.check(${CODEC}.makeFilter((k) => ${CODEC}.is(${keySchema})(k))), ${value}) as unknown as ${CODEC}.Codec<any>)`;
  };
  const struct = (fields: Field[], tagged: string[] = []) => `${CODEC}.Struct({ ${[...tagged, ...fields.map((f) => `${f.name}: ${of(f.type)}`)].join(", ")} })`;
  const held = (body: string): string => {
    const parts = splitTopLevel(body, "|");
    if (parts.every((part) => part.startsWith('"'))) return `${CODEC}.Literals(${JSON.stringify(parts.map((part) => JSON.parse(part) as string))})`;
    if (!parts.every((part) => part.startsWith("{"))) return of(body);
    const structs = parts.map((part) => fieldsOf(part.slice(1, -1))).map((fields) =>
      fields[0]?.name === "tag" && fields[0].type.startsWith('"')
        ? struct(fields.slice(1), [`${fields[0].name}: ${CODEC}.Literal(${fields[0].type})`])
        : struct(fields),
    );
    return parts.length > 1 ? `${CODEC}.Union([${structs.join(", ")}])` : structs[0];
  };
  const checked = (type: string) => type.match(CHECKED);
  const schema = ({ name: type, shape }: Declared): string =>
    shape.kind === "literals" ? `${CODEC}.Literals(${JSON.stringify(shape.values)})`
    : shape.kind === "alias" && checked(shape.type) ? `(${of(checked(shape.type)![2])}.check(${CODEC}.makeFilter((held) => ${checked(shape.type)![1]}(held))) as unknown as ${CODEC}.Codec<T.${type}>)`
    : shape.kind === "record" ? struct(shape.fields)
    : shape.kind === "alias" && SECRET.test(shape.type) ? `(${held(shape.type.replace(SECRET, "").slice(0, -1))} as unknown as ${CODEC}.Codec<T.${type}>)`
    : shape.kind === "alias" ? of(shape.type)
    : shape.kind === "instance" ? fail(`internal: ${name} has no Schema for an instance`)
    : `${CODEC}.Union([${shape.variants.map((v) => struct(v.fields, [`${shape.key}: ${CODEC}.Literal(${JSON.stringify(v.name)})`])).join(", ")}])`;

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

  const hasWideCodec = new Set<string>();
  const isWideType = (d: Declared): boolean => {
    const tokens = mentioned(d);
    if (tokens.includes("bigint")) return true;
    return tokens.some((tok) => hasWideCodec.has(tok) || foreignTypes.has(tok));
  };
  for (const d of ordered) {
    if (isWideType(d)) hasWideCodec.add(d.name);
  }

  const exprs = ordered.map((d) => ({ d, expr: schema(d) }));
  const constants = exprs.map(({ d, expr }) => {
    const codecType = hasWideCodec.has(d.name) ? `${CODEC}.Codec<T.${d.name}, unknown>` : `${CODEC}.Codec<T.${d.name}>`;
    return `const ${own(d.name)}: ${codecType} = ${expr};`;
  });

  const helperLines: string[] = [];
  if (usesInt) {
    helperLines.push(`const ${INT} = ${CODEC}.Int.check(${CODEC}.isBetween({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }));`);
  }
  if (usesBigInt) {
    helperLines.push(`const ${BIGINT} = ${CODEC}.String.check(${CODEC}.isPattern(/^(?:0|-?[1-9][0-9]*)$/)).pipe(${CODEC}.decodeTo(${CODEC}.BigInt, ${TRANSFORM}.transform({ decode: (s) => BigInt(s), encode: (n) => n.toString() })));`);
  }
  if (usesMap) {
    helperLines.push(
      `const ${NULL_PROTO} = (r: any): any => {`,
      `  const out = Object.create(null) as Record<string, unknown>;`,
      `  for (const k of Object.keys(r)) out[k] = r[k];`,
      `  return out;`,
      `};`,
      `const ${MAP_CODEC} = <V extends ${CODEC}.Top>(key: ${CODEC}.Record.Key, value: V): ${CODEC}.Codec<Record<string, V["Type"]>, Record<string, V["Encoded"]>> => {`,
      `  const rec = ${CODEC}.Record(${CODEC}.String, value).check(${CODEC}.isPropertyNames(key));`,
      `  const normalize = ${TRANSFORM}.transform({ decode: ${NULL_PROTO}, encode: ${NULL_PROTO} });`,
      `  return rec.pipe(`,
      `    ${CODEC}.decodeTo(`,
      `      ${CODEC}.declare(`,
      `        (u): u is Record<string, V["Type"]> => typeof u === "object" && u !== null && !Array.isArray(u),`,
      `        {`,
      `          toCodecJson: () => ${CODEC}.link<Record<string, V["Type"]>>()(rec, normalize),`,
      `          toCodecArbitrary: () => ${CODEC}.link<Record<string, V["Type"]>>()(${CODEC}.Record(key, value), normalize),`,
      `        },`,
      `      ),`,
      `      normalize,`,
      `    ),`,
      `  ) as unknown as ${CODEC}.Codec<Record<string, V["Type"]>, Record<string, V["Encoded"]>>;`,
      `};`,
    );
  }

  return {
    hasBigInt: usesBigInt,
    lines: [
      `import * as ${CODEC} from "effect/Schema";`,
      ...(usesBigInt || usesMap ? [`import * as ${TRANSFORM} from "effect/SchemaTransformation";`] : []),
      ...[...modules].sort().map((m) => `import { ${SCHEMAS} as adapter_schemas_${m} } from "./${foreignPrefix}${m}${foreignSuffix}";`),
      ``,
      ...helperLines,
      ...constants,
      `/**`,
      ` * A Schema for each type of gen/${name}.ts, by the type's name: a value of that type as \`parseEvent\` and \`parseState\``,
      ` * take one (whole numbers held exactly, sets that hold nothing twice), to decode, encode or generate. A state also`,
      ` * satisfies every \`always\` rule, which only \`decodeState\` checks.`,
      ` */`,
      `export const ${SCHEMAS} = { ${types.map((d) => `${d.name}: ${own(d.name)}`).join(", ")} };`,
      `export const ${STANDARD_SCHEMAS} = { ${types.map((d) => `${d.name}: ${CODEC}.toStandardSchemaV1(${own(d.name)})`).join(", ")} } as const;`,
      `export const ${STANDARD_JSON_SCHEMAS} = { ${types.map((d) => `${d.name}: ${CODEC}.toStandardJSONSchemaV1(${own(d.name)})`).join(", ")} } as const;`,
      ``,
    ],
  };
}

export function snapshotHelperLines(name: string, indent = ""): string[] {
  const freeze = `snapshot_${name}`;
  const capture = `snapshot_in_${name}`;
  const frozenSet = `snapshot_frozen_${name}`;
  const copyHelper = `snapshot_copy_${name}`;
  const cacheSet = `snapshot_cache_set_${name}`;
  const p = indent;
  return [
    `${p}const ${frozenSet} = new WeakSet<object>();`,
    `${p}/** @throws {never} */`,
    `${p}export function ${freeze}<A>(value: A): A {`,
    `${p}  if (value === null || typeof value !== "object" || ${frozenSet}.has(value)) return value;`,
    `${p}  if (!Object.isFrozen(value)) Object.freeze(value);`,
    `${p}  ${frozenSet}.add(value);`,
    `${p}  if (Array.isArray(value)) {`,
    `${p}    for (let i = 0; i < value.length; i++) ${freeze}(value[i]);`,
    `${p}  } else {`,
    `${p}    for (const key of Object.keys(value)) ${freeze}((value as Record<string, unknown>)[key]);`,
    `${p}  }`,
    `${p}  return value;`,
    `${p}}`,
    `${p}function ${copyHelper}(value: unknown, seen: WeakMap<object, unknown>): unknown {`,
    `${p}  if (value === null || typeof value !== "object" || ${frozenSet}.has(value)) return value;`,
    `${p}  const existing = seen.get(value);`,
    `${p}  if (existing !== undefined) return existing;`,
    `${p}  if (Array.isArray(value)) {`,
    `${p}    const copy: unknown[] = new Array(value.length);`,
    `${p}    seen.set(value, copy);`,
    `${p}    for (let i = 0; i < value.length; i++) copy[i] = ${copyHelper}(value[i], seen);`,
    `${p}    Object.freeze(copy);`,
    `${p}    ${frozenSet}.add(copy);`,
    `${p}    return copy;`,
    `${p}  }`,
    `${p}  const copy: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {};`,
    `${p}  seen.set(value, copy);`,
    `${p}  for (const key of Object.keys(value)) {`,
    `${p}    const item = ${copyHelper}((value as Record<string, unknown>)[key], seen);`,
    `${p}    if (key === "__proto__") Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });`,
    `${p}    else copy[key] = item;`,
    `${p}  }`,
    `${p}  Object.freeze(copy);`,
    `${p}  ${frozenSet}.add(copy);`,
    `${p}  return copy;`,
    `${p}}`,
    `${p}/** @throws {never} */`,
    `${p}export function ${capture}<A>(value: A): A {`,
    `${p}  if (value === null || typeof value !== "object" || ${frozenSet}.has(value)) return value;`,
    `${p}  if (!Array.isArray(value)) {`,
    `${p}    const keys = Object.keys(value);`,
    `${p}    let flat = true;`,
    `${p}    for (const key of keys) {`,
    `${p}      const item = (value as Record<string, unknown>)[key];`,
    `${p}      if (item !== null && typeof item === "object" && !${frozenSet}.has(item)) { flat = false; break; }`,
    `${p}    }`,
    `${p}    if (flat) {`,
    `${p}      const copy: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {};`,
    `${p}      for (const key of keys) {`,
    `${p}        const item = (value as Record<string, unknown>)[key];`,
    `${p}        if (key === "__proto__") Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });`,
    `${p}        else copy[key] = item;`,
    `${p}      }`,
    `${p}      Object.freeze(copy);`,
    `${p}      ${frozenSet}.add(copy);`,
    `${p}      return copy as A;`,
    `${p}    }`,
    `${p}  }`,
    `${p}  return ${copyHelper}(value, new WeakMap()) as A;`,
    `${p}}`,
    `${p}/** @throws {never} */`,
    `${p}export function ${cacheSet}<S>(cache: Map<string, { readonly raw: string; readonly state: S }>, key: string, raw: string, state: S): void {`,
    `${p}  cache.delete(key);`,
    `${p}  cache.set(key, { raw, state });`,
    `${p}  if (cache.size > 128) {`,
    `${p}    const oldest = cache.keys().next().value;`,
    `${p}    if (oldest !== undefined) cache.delete(oldest);`,
    `${p}  }`,
    `${p}}`,
  ];
}

interface MachineSectionParams {
  readonly name: string;
  readonly out: string[];
  readonly types: string[];
  readonly consts: ParsedConst[];
  readonly step: ParsedFun;
  readonly usesBigInt: boolean;
  readonly storageCodec: boolean;
}

function buildMachineSections({ name, out, types, consts, step, usesBigInt, storageCodec }: MachineSectionParams): CachedTemplate {
  const freeze = `snapshot_${name}`;
  const capture = `snapshot_in_${name}`;
  const storedCache = `snapshot_cache_${name}`;
  const cacheSet = `snapshot_cache_set_${name}`;
  const prove = `adapter_prove_${name}`;
  const typed = (typeText: string, otherwise: string) => (types.includes(typeText) ? `T.${typeText}` : otherwise);
  const state = typed(step.params[0].type, "Parameters<typeof step>[0]");
  const stepped = typed(step.returnType, "ReturnType<typeof step>");
  const sender = step.params[2] && typed(step.params[2].type, "Parameters<typeof step>[2]");
  const emits = step.returnType !== step.params[0].type;
  const admitted = consts.some((c) => c.name === "admits");
  const signed = (event: string) => (sender ? `, by: ${RUNTIME}.Sender<${admitted ? `(typeof admits)[${event}["type"]][number]` : sender}>` : "");
  const by = signed("E");
  const passed = sender ? ", by" : "";
  const guard = `, isCurrent?: (state: ${state}) => boolean`;
  const proven = (event: string) => `${RUNTIME}.Proven<${stepped}, ${JSON.stringify(name)}, ${event}>`;
  const stringifyExpr = storageCodec ? "encodeStoredState(next)" : usesBigInt
    ? `JSON.stringify(next, (_k, v) => (typeof v === "bigint" ? v.toString() : v))`
    : `JSON.stringify(next)`;

  const beforeKey = [
    ...out,
    `import * as Context from "effect/Context";`,
    `import * as Data from "effect/Data";`,
    `import * as Effect from "effect/Effect";`,
    `import * as Layer from "effect/Layer";`,
    `import * as Ref from "effect/Ref";`,
    `import type * as Stream from "effect/Stream";`,
    `import * as SubscriptionRef from "effect/SubscriptionRef";`,
    `import * as KeyValueStore from "effect/persistence/KeyValueStore";`,
    `import { PreventSchedulerYield } from "effect/References";`,
    ``,
    `/** The rules do not allow this event in this state${sender ? " from this sender" : ""}. */`,
    `export class Rejected extends Data.TaggedError("Rejected")<{ readonly event: T.Event; readonly state: ${state}${sender ? `; readonly by: ${sender}` : ""} }> {}`,
    `/** An untrusted value that is not an event. */`,
    `export class NotAnEvent extends Data.TaggedError("NotAnEvent")<{ readonly input: unknown }> {}`,
    `/** An untrusted value that is not a state satisfying every \`always\` rule. */`,
    `export class NotAState extends Data.TaggedError("NotAState")<{ readonly input: unknown }> {}`,
    ...(sender ? [`/** An untrusted value that is not a sender. */`, `export class NotASender extends Data.TaggedError("NotASender")<{ readonly input: unknown }> {}`] : []),
    ``,
    `/** \`parseEvent\`, failing where it returns undefined. */`,
    `export function decodeEvent(input: unknown): Effect.Effect<T.Event, NotAnEvent> {`,
    `  return Effect.suspend(() => {`,
    `    const event = parseEvent(input);`,
    `    return event === undefined ? Effect.fail(new NotAnEvent({ input })) : Effect.succeed(${freeze}(event));`,
    `  });`,
    `}`,
    ``,
    `/** \`parseState\`, failing where it returns undefined. */`,
    `export function decodeState(input: unknown): Effect.Effect<${state}, NotAState> {`,
    `  return Effect.suspend(() => {`,
    `    const parsed = parseState(input);`,
    `    return parsed === undefined ? Effect.fail(new NotAState({ input })) : Effect.succeed(${freeze}(parsed));`,
    `  });`,
    `}`,
    ...(sender ? [
      ``,
      `/** \`parseSender\`, failing where it returns undefined. */`,
      `export function decodeSender(input: unknown): Effect.Effect<${sender}, NotASender> {`,
      `  return Effect.suspend(() => {`,
      `    const parsed = parseSender(input);`,
      `    return parsed === undefined ? Effect.fail(new NotASender({ input })) : Effect.succeed(${freeze}(parsed));`,
      `  });`,
      `}`,
    ] : []),
    ``,
    `/** \`step\`, failing where \`enabled\` refuses the event instead of leaving the state unchanged. What it returns proves the event was accepted. */`,
    `export function apply<E extends T.Event>(current: ${state}, event: E${by}): Effect.Effect<${proven("E")}, Rejected> {`,
    `  return Effect.suspend(() => {`,
    `    if (!enabled(current, event${passed})) return Effect.fail(new Rejected({ event, state: current${passed} }));`,
    `    return Effect.succeed(${prove}(step(current, event${passed}), event));`,
    `  });`,
    `}`,
    ``,
    `/** The state, and the one way to change it: an event the rules allow, applied before the next is looked at. */`,
    `export namespace Machine {`,
    `  export interface Shape {`,
    `    /** The state the Machine was made with, or the last one an event sent to it led to; then each one an event sent to it leads to. */`,
    `    readonly changes: Stream.Stream<${state}>;`,
    `    /** The state as it is kept now. */`,
    `    get(): Effect.Effect<${state}>;`,
    `    /** An event already parsed. An optional source check runs under the writer immediately before saving. A value from outside goes through \`receive\`. */`,
    `    send<E extends T.Event>(event: E${by}${guard}): Effect.Effect<${proven("E")}, Rejected>;`,
    `    receive(input: unknown${signed("T.Event")}): Effect.Effect<${proven("T.Event")}, NotAnEvent | Rejected>;`,
    `  }`,
    `}`,
    `export class Machine extends Context.Service<Machine, Machine.Shape>()(`,
  ].join("\n");

  const afterKey = [
    `) {}`,
    ``,
    `function snapshot_machine_${name}<E>(load: () => Effect.Effect<${state}, E>, keep: (next: ${state}) => Effect.Effect<void>, peek: () => Effect.Effect<${state}, E>): Effect.Effect<Machine.Shape, E> {`,
    `  return Effect.gen(function* () {`,
    `    const shown = yield* SubscriptionRef.make(${capture}(yield* load()));`,
    `    function send<E2 extends T.Event>(event: E2${signed("E2")}${guard}): Effect.Effect<${proven("E2")}, Rejected> {`,
    `      const input = ${capture}({ event${passed} });`,
    `      return Effect.uninterruptible(`,
    `        SubscriptionRef.modifyEffect(shown, () => Effect.gen(function* () {`,
    `          const current = ${capture}(yield* Effect.orDie(load()));`,
    `          if (!enabled(current, input.event${sender ? ", input.by" : ""})) return yield* Effect.fail(new Rejected({ ...input, state: current }));`,
    `          const next = ${freeze}(step(current, input.event${sender ? ", input.by" : ""}));`,
    `          const nextState = ${emits ? "next.state" : "next"};`,
    `          const save = Effect.gen(function* () {`,
    `            if (isCurrent && !isCurrent(current)) return yield* Effect.fail(new Rejected({ ...input, state: current }));`,
    `            yield* keep(nextState);`,
    `          });`,
    `          yield* isCurrent ? Effect.provideService(save, PreventSchedulerYield, true) : save;`,
    `          return [${freeze}(${prove}(next, input.event)), nextState] as const;`,
    `        })),`,
    `      );`,
    `    }`,
    `    return {`,
    `      changes: SubscriptionRef.changes(shown),`,
    `      get: () => Effect.map(Effect.orDie(peek()), (s) => ${capture}(s)),`,
    `      send,`,
    `      receive: (input: unknown${signed("T.Event")}) => Effect.flatMap(decodeEvent(input), (event) => send(event${passed})),`,
    `    };`,
    `  });`,
    `}`,
    ``,
    `/**`,
    ` * A Machine over a state kept elsewhere: \`load\` reads it and \`keep\` writes it. Each event is applied to what \`load\``,
    ` * reads when it is sent, so that a state another writer kept since is stepped from, never written over, and the state`,
    ` * it leads to goes to \`keep\` before \`send\` returns. It fails as the first \`load\` does; where a later \`load\` fails`,
    ` * or \`keep\` dies, \`send\` dies and the state stays as it was. It never shares a state with its callers.`,
    ` */`,
    `export function machineOver<E>(load: () => Effect.Effect<${state}, E>, keep: (next: ${state}) => Effect.Effect<void>): Effect.Effect<Machine.Shape, E> {`,
    `  return snapshot_machine_${name}(load, keep, load);`,
    `}`,
    ``,
    `/** A Machine in memory, from \`initial\` or a state \`decodeState\` returned. */`,
    `export function machine(start: ${state} = initial): Layer.Layer<Machine> {`,
    `  return Layer.effect(Machine, Effect.gen(function* () {`,
    `    const kept = yield* Ref.make(start === initial ? ${freeze}(start) : ${capture}(start));`,
    `    return yield* machineOver(() => Ref.get(kept), (next) => Ref.set(kept, next));`,
    `  }));`,
    `}`,
    ``,
    `const ${storedCache} = new WeakMap<object, Map<string, { readonly raw: string; readonly state: ${state} }>>();`,
    ``,
    `/**`,
    ` * A Machine kept in the KeyValueStore under \`key\`, as JSON: each event is applied to what is stored there when it`,
    ` * is sent, read through \`decodeState\`, or to \`start\` where nothing is, so that a state another page or program`,
    ` * stored since is stepped from, never written over. What is stored and is not a state fails the layer with NotAState,`,
    ` * and a later \`send\` dies on it, so that it is never written over either. Each state an event leads to is stored`,
    ` * before \`send\` returns: where the store does not take it, \`send\` dies and the state stays as it was.`,
    ` */`,
    `export function stored(key: string, start: ${state} = initial) {`,
    `  return Layer.effect(Machine, Effect.gen(function* () {`,
    `    const store = yield* KeyValueStore.KeyValueStore;`,
    `    const fallback = start === initial ? ${freeze}(start) : ${capture}(start);`,
    `    let entries = ${storedCache}.get(store);`,
    `    if (entries === undefined) {`,
    `      entries = new Map();`,
    `      ${storedCache}.set(store, entries);`,
    `    }`,
    `    const cache = entries;`,
    `    let loadedRaw: string | undefined = undefined;`,
    `    function readEntry() {`,
    `      return Effect.gen(function* () {`,
    `        const found = yield* store.get(key);`,
    `        if (found === undefined) {`,
    `          cache.delete(key);`,
    `          return { raw: undefined as string | undefined, state: fallback };`,
    `        }`,
    `        const cached = cache.get(key);`,
    `        if (cached !== undefined && cached.raw === found) {`,
    `          ${cacheSet}(cache, key, found, cached.state);`,
    `          return { raw: found as string | undefined, state: cached.state };`,
    `        }`,
    `        cache.delete(key);`,
    `        const parsed = yield* Effect.try({ try: () => JSON.parse(found) as unknown, catch: () => new NotAState({ input: found }) });`,
    ...(storageCodec ? [
      `        const storedState = parseStoredState(parsed);`,
      `        if (storedState === undefined) return yield* Effect.fail(new NotAState({ input: parsed }));`,
      `        const decoded = ${freeze}(storedState);`,
    ] : [`        const decoded = yield* decodeState(parsed);`]),
    `        ${cacheSet}(cache, key, found, decoded);`,
    `        return { raw: found as string | undefined, state: decoded };`,
    `      });`,
    `    }`,
    `    function load() {`,
    `      return Effect.map(readEntry(), (entry) => {`,
    `        loadedRaw = entry.raw;`,
    `        return entry.state;`,
    `      });`,
    `    }`,
    `    function peek() {`,
    `      return Effect.map(readEntry(), (entry) => entry.state);`,
    `    }`,
    `    function keep(next: ${state}) {`,
    `      return Effect.gen(function* () {`,
    `        const cached = cache.get(key);`,
    `        if (loadedRaw !== undefined && cached !== undefined && cached.raw === loadedRaw && Object.is(cached.state, next)) return;`,
    `        const raw = ${stringifyExpr};`,
    `        if (loadedRaw !== undefined && loadedRaw === raw) {`,
    `          ${cacheSet}(cache, key, raw, next);`,
    `          return;`,
    `        }`,
    `        yield* Effect.orDie(store.set(key, raw));`,
    `        loadedRaw = raw;`,
    `        ${cacheSet}(cache, key, raw, next);`,
    `      });`,
    `    }`,
    `    return yield* snapshot_machine_${name}(load, keep, peek);`,
    `  }));`,
    `}`,
    ``,
  ].join("\n");
  return { beforeKey, afterKey };
}

function buildTemplate(name: string, source: string, text: string, options: EffectAdapterOptions): CachedTemplate {
  const { types: declared, foreign, foreignTypes, consts: constants, funs } = parseGeneratedTs(text);
  const types = declared.map((d) => d.name);
  const isInstance = (c: ParsedConst) => declared.find((d) => d.name === c.type)?.shape.kind === "instance";
  const instances = constants.filter(isInstance);
  const consts = constants.filter((c) => !isInstance(c));
  const held = (c: ParsedConst) => `adapter_instance_${c.name}`;
  const doc = (said: string) => `/** ${said ? `${said} ` : ""}@throws {never} */`;
  const narrowed = (f: ParsedFun) => {
    const some = f.params.length === 1 && f.returnType === "boolean" ? declared.find((d) => d.name === subsetName(f.name, f.params[0].type)) : undefined;
    return some?.shape.kind === "literals" && some.shape.of === f.params[0].type ? `${f.params[0].name} is ${some.name}` : f.returnType;
  };
  const wrapper = (f: ParsedFun) =>
    `${doc(f.doc)}\nexport function ${f.name}(${f.paramsText}): ${narrowed(f)} { return M.${f.name}(${f.params.map((p) => p.name).join(", ")}); }`;
  const names = [...consts.map((c) => c.name), ...funs.map((f) => f.name)];
  const prove = `adapter_prove_${name}`;
  const step = funs.find((f) => f.name === "step");

  const reserved = (step ? [...OWN, SCHEMAS, STANDARD_SCHEMAS, STANDARD_JSON_SCHEMAS] : types.length ? [SCHEMAS, STANDARD_SCHEMAS, STANDARD_JSON_SCHEMAS] : [])
    .find((n) => names.includes(n) || types.includes(n)) ?? (types.length && names.includes("T") ? "T" : undefined);
  if (reserved) fail(`${source}: \`${reserved}\` is a name of the generated Effect adapter (gen/${name}.effect.ts); name the definition otherwise`);

  const schemas = schemaLines(name, declared, foreignTypes, options);
  const usesBigInt = schemas.hasBigInt || /\bbigint\b/.test(text);
  const inputOf = (c: ParsedConst) => (declared.some((d) => d.name === `${c.type}Input` && d.shape.kind !== "instance") ? `adapter_schema_${c.type}Input` : undefined);
  const bound = instances.flatMap((c) => [
    `/** ${c.doc ? `${c.doc} ` : ""}The instance, the Schema of its input, as a type the events of its machine, and this package's filers of its receipts, for its kind's lowering. */`,
    `export const ${c.name}: ${RUNTIME}.Bound<T.${c.type}, ${inputOf(c) ? `typeof ${inputOf(c)}` : "undefined"}, ${step ? "T.Event" : "never"}, ${JSON.stringify(name)}> = { instance: ${held(c)}, input: ${inputOf(c) ?? "undefined"}, receipt: (effect, proof) => ${RUNTIME}.fileReceipt(${JSON.stringify(name)}, effect, proof), debt: (effect) => ${RUNTIME}.fileDebt(${JSON.stringify(name)}, effect) };`,
  ]);

  const pureExports = names.length || instances.length ? [
    ...consts.map((c) => `${doc(c.doc)}\nexport const ${c.name}: ${c.type} = M.${c.name};`),
    ...instances.map((c) => `const ${held(c)}: ${c.type} = M.${c.name};`),
    ...funs.map(wrapper),
    ...(step ? [
      ...snapshotHelperLines(name),
      `/** @throws {never} */`,
      `function ${prove}<A, B extends { readonly type: string }>(state: A, event: B): ${RUNTIME}.Proven<A, ${JSON.stringify(name)}, B> { return ${RUNTIME}.prove(${JSON.stringify(name)}, state, event); }`,
    ] : []),
    ``,
  ] : [];

  const imports: string[] = [
    `export type * from "./${name}.ts";`,
    ...(names.length || instances.length ? [`import * as M from "./${name}.ts";`] : []),
    ...(types.length ? [`import type * as T from "./${name}.ts";`] : []),
    ...(types.length && (names.length || instances.length) ? [`import type { ${types.join(", ")} } from "./${name}.ts";`] : []),
    ...(names.length || instances.length ? foreign : []),
    ...(step || instances.length ? [`import * as ${RUNTIME} from "./_machine.ts";`] : []),
  ];

  const out = [
    `// GENERATED from ${source} by vibestack/spec.ts. Do not edit: change the spec and run \`pnpm gen\`.`,
    `// gen/${name}.ts for Effect code: its definitions as functions that throw nothing${types.length ? ", a Schema for each of its types" : ""}${step ? ", and its state machine as typed failures and a service" : ""}.`,
    ...imports,
    ``,
    ...pureExports,
    ...schemas.lines,
    ...bound,
    ...(bound.length ? [``] : []),
  ];
  if (!step) return { beforeKey: [...out, ``].join("\n") };
  return buildMachineSections({ name, out, types, consts, step, usesBigInt, storageCodec: names.includes("parseStoredState") });
}

export function effectAdapterTs(
  name: string,
  source: string,
  text: string,
  namespace: string,
  options: EffectAdapterOptions = {},
): string {
  name = adapterText(name);
  source = adapterPath(source);
  text = adapterSource(text);
  namespace = adapterText(namespace);
  options = adapterValue(options) as EffectAdapterOptions;
  const foreignSuffix = options.foreignSuffix ?? ".effect.ts";
  const foreignPrefix = options.foreignPrefix ?? "";
  const cacheKey = createHash("sha256")
    .update(name).update("\0")
    .update(source).update("\0")
    .update(foreignPrefix).update("\0")
    .update(foreignSuffix).update("\0")
    .update(text)
    .digest("hex");
  let entry = templateCache.get(cacheKey);
  if (entry === undefined) {
    entry = buildTemplate(name, source, text, options);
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

type NormalizedEveryAuth =
  | "Public"
  | "Authenticated"
  | { readonly tag: "Role"; readonly value: string }
  | { readonly tag: "OrgRole"; readonly value: string };

function normalizeEveryAuth(raw: unknown): NormalizedEveryAuth {
  if (raw === "Public" || raw === "Authenticated") return raw;
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (obj.tag === "Public") return "Public";
    if (obj.tag === "Authenticated") return "Authenticated";
    if (obj.tag === "Role" && typeof obj.value === "string") return { tag: "Role", value: obj.value };
    if (obj.tag === "OrgRole" && typeof obj.value === "string") return { tag: "OrgRole", value: obj.value };
  }
  return "Authenticated";
}

function readMachineSpec(raw: unknown, fallback: string): string {
  if (typeof raw === "string" && raw) return raw;
  if (raw && typeof raw === "object") {
    const spec = (raw as Record<string, unknown>).spec;
    if (typeof spec === "string" && spec) return spec;
  }
  return fallback;
}

export function everyKindsTs(name: string, source: string, held?: Held): string | undefined {
  name = adapterText(name);
  source = adapterPath(source);
  held = held === undefined ? undefined : { ...held, evaluated: adapterValue(held.evaluated) as Held["evaluated"] };
  if (!held?.evaluated.length) return undefined;

  const endpoints: {
    readonly name: string;
    readonly procedure: string;
    readonly does: string;
    readonly auth: NormalizedEveryAuth;
    readonly machine: string;
  }[] = [];
  const mounts: {
    readonly name: string;
    readonly route: string;
    readonly plugin: string;
    readonly auth: NormalizedEveryAuth;
    readonly machine: string;
  }[] = [];

  for (const item of held.evaluated) {
    const typeTail = item.instance.type.split("::").pop();
    const val = (item.value && typeof item.value === "object" ? item.value : {}) as Record<string, unknown>;
    if (typeTail === "EveryEndpoint") {
      endpoints.push({
        name: item.instance.name,
        procedure: String(val.procedure ?? ""),
        does: String(val.does ?? ""),
        auth: normalizeEveryAuth(val.auth),
        machine: readMachineSpec(val.machine, name),
      });
    } else if (typeTail === "EveryMount") {
      mounts.push({
        name: item.instance.name,
        route: String(val.route ?? ""),
        plugin: String(val.plugin ?? ""),
        auth: normalizeEveryAuth(val.auth),
        machine: readMachineSpec(val.machine, name),
      });
    }
  }

  if (!endpoints.length && !mounts.length) return undefined;

  const endpointLines = endpoints.map((e) => `  ${JSON.stringify(e)},`);
  const mountLines = mounts.map((m) => `  ${JSON.stringify(m)},`);

  return [
    `// GENERATED from ${source} by vibestack/spec.ts. Do not edit: change the spec and run \`pnpm gen\`.`,
    `// Typed everything.dev plugin contract surface for gen/${name}.ts: oRPC procedures, UI mounts, and exhaustive binders.`,
    ``,
    `export type EveryAuthPolicy =`,
    `  | "Public"`,
    `  | "Authenticated"`,
    `  | { readonly tag: "Role"; readonly value: string }`,
    `  | { readonly tag: "OrgRole"; readonly value: string };`,
    ``,
    `export interface EveryEndpointDef {`,
    `  readonly name: string;`,
    `  readonly procedure: string;`,
    `  readonly does: string;`,
    `  readonly auth: EveryAuthPolicy;`,
    `  readonly machine: string;`,
    `}`,
    ``,
    `export interface EveryMountDef {`,
    `  readonly name: string;`,
    `  readonly route: string;`,
    `  readonly plugin: string;`,
    `  readonly auth: EveryAuthPolicy;`,
    `  readonly machine: string;`,
    `}`,
    ``,
    `export const EVERY_ENDPOINTS = [`,
    ...endpointLines,
    `] as const satisfies readonly EveryEndpointDef[];`,
    ``,
    `export const EVERY_MOUNTS = [`,
    ...mountLines,
    `] as const satisfies readonly EveryMountDef[];`,
    ``,
    `export type EveryEndpointProcedure = (typeof EVERY_ENDPOINTS)[number]["procedure"];`,
    `export type EveryMountRoute = (typeof EVERY_MOUNTS)[number]["route"];`,
    ``,
    `export type EveryEndpointHandlers<T = unknown> = {`,
    `  readonly [P in EveryEndpointProcedure]: T;`,
    `};`,
    ``,
    `export function bindEveryEndpoints<const Handlers extends EveryEndpointHandlers>(`,
    `  handlers: Handlers & Record<Exclude<keyof Handlers, EveryEndpointProcedure>, never>,`,
    `): Handlers {`,
    `  const record = handlers as Record<string, unknown>;`,
    `  for (const endpoint of EVERY_ENDPOINTS) {`,
    `    if (!Object.prototype.hasOwnProperty.call(record, endpoint.procedure) || record[endpoint.procedure] === undefined) {`,
    `      throw new Error(\`Missing handler for declared EveryEndpoint procedure "\${endpoint.procedure}"\`);`,
    `    }`,
    `  }`,
    `  return handlers;`,
    `}`,
    ``,
    `export function assertEveryMounts<const Mounts extends ReadonlyArray<{ readonly route: EveryMountRoute }>>(`,
    `  mounts: Mounts,`,
    `): Mounts {`,
    `  const seen = new Set(mounts.map((m) => m.route));`,
    `  for (const mount of EVERY_MOUNTS) {`,
    `    if (!seen.has(mount.route)) {`,
    `      throw new Error(\`Missing UI mount for declared EveryMount route "\${mount.route}"\`);`,
    `    }`,
    `  }`,
    `  return mounts;`,
    `}`,
    ``,
  ].join("\n");
}
