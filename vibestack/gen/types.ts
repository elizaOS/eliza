// Quint types as the type checker reports them, and everything that is decided by walking one: how TypeScript and
// the harness spell it, how an untrusted value is tested and copied, and how a value in a simulated trace is read.
import type { ComparisonShape } from "../conformance.ts";

export type Json = any;
export const fail = (msg: string): never => { throw new Error(msg); };

/** Reads the type the checker inferred for an expression, failing where it recorded none. */
export const typeOfIn = (inferred: (id: number) => Json | undefined) => (id: number): Json => inferred(id) ?? fail(`no inferred type for expression ${id}`);

const PRIMITIVE: Record<string, string> = { int: "number", bool: "boolean", str: "string" };
/** What a declaration writes before an array that is a set (`declared`, below). */
export const SET_MARK = "/* set */";
/** The optional field that tells one named integer or string from another in the module Node runs (`declaration`, below). */
export const FLAVOR = "__named";

/**
 * `typedefs` are the types a module can name: its own and those of the specs it imports. A type the module defines
 * is spelled with `prefix` in TypeScript; one from another module is spelled <module>_<name>.
 */
/**
 * The integer in a trace value that Quint wrote as a bignumber.js object rather than as {"#bigint": "<digits>"}.
 * Quint 0.33 reads the Rust simulator's output through json-bigint, which turns every integer of 16 or more
 * digits into a BigNumber; the trace then holds its fields: sign s, exponent e, and digit groups c of base 10^14,
 * the first group holding the digits before the remaining full groups. Anything else, or a fraction, is undefined.
 */
export const bigNumberInteger = (v: any): bigint | undefined => {
  const digits = (x: any): string | undefined => (typeof x?.["#bigint"] === "string" && /^-?\d+$/.test(x["#bigint"]) ? x["#bigint"] : undefined);
  if (v === null || typeof v !== "object" || Object.keys(v).sort().join() !== "c,e,s" || !Array.isArray(v.c) || v.c.length === 0) return undefined;
  const sign = digits(v.s), exponent = digits(v.e), groups = v.c.map(digits);
  if ((sign !== "1" && sign !== "-1") || exponent === undefined || groups.some((g: string | undefined) => g === undefined || g.startsWith("-") || g.length > 14)) return undefined;
  const coefficient = groups.map((g: string, i: number) => (i === 0 ? g : g.padStart(14, "0"))).join("");
  const shift = BigInt(exponent) - BigInt(coefficient.length - 1);
  return shift < 0n ? undefined : BigInt(sign) * BigInt(coefficient) * 10n ** shift;
};

interface ParserContext {
  fields: (t: Json) => Json[];
  typedef: (n: string) => Json;
  resolve: (t: Json) => Json;
  payload: (variant: Json) => Json | undefined;
  tagged: (t: Json) => boolean;
  keyOf: (t: Json) => Json;
  typeName: (d: Json) => string;
  tsType: (t: Json) => string;
  /** Whether a type is a secret the module Node runs holds behind a brand. */
  sealedSecret: (t: Json) => boolean;
}

function buildParsers(ctx: ParserContext, exact = false) {
  const { fields, typedef, resolve, payload, tagged, keyOf, typeName, tsType, sealedSecret } = ctx;
  const made = new Map<string, string>();
  const bodyOf = (v: string, t0: Json, depth: number): string | undefined => {
    const t = resolve(t0);
    const o = `o${depth}`;
    const r = `r${depth}`;
    const i = `i${depth}`;
    const k = `k${depth}`;
    const item = `item${depth}`;
    const res = `out${depth}`;
    const seen = `seen${depth}`;
    const recFields = (rec: Json, prefix: string) => fields(rec).flatMap((f, idx) => {
      const rawVar = `${prefix}r${idx}`;
      const valVar = `${prefix}v${idx}`;
      const keyLit = JSON.stringify(f.fieldName);
      return [
        `const ${rawVar} = Object.hasOwn(${o}, ${keyLit}) ? ${o}[${keyLit}] : undefined;`,
        `const ${valVar} = ${parse(rawVar, f.fieldType, depth + 1)};`,
        `if (${valVar} === undefined) return undefined;`,
      ];
    });
    const recLit = (rec: Json, prefix: string) => fields(rec).map((f, idx) => `${f.fieldName}: ${prefix}v${idx}`).join(", ");
    if (t.kind === "rec") {
      const fs = fields(t);
      return [
        `if (typeof ${v} !== "object" || ${v} === null || Array.isArray(${v})) return undefined;`,
        `const ${o} = ${v} as Record<string, unknown>;`,
        ...(exact ? [`if (Object.keys(${o}).length !== ${fs.length}) return undefined;`] : []),
        ...recFields(t, `f${depth}_`),
        `return { ${recLit(t, `f${depth}_`)} };`,
      ].join(" ");
    }
    if (tagged(t)) {
      const tag = `tag${depth}`;
      const arms = fields(t).map((f, armIdx) => {
        const carried = payload(f);
        const count = 1 + (carried ? fields(carried).length : 0);
        const prefix = `a${depth}_${armIdx}_`;
        const armBody = [
          ...(exact ? [`if (Object.keys(${o}).length !== ${count}) return undefined;`] : []),
          ...(carried ? recFields(carried, prefix) : []),
          `return { ${[`tag: ${JSON.stringify(f.fieldName)}`, ...(carried ? [recLit(carried, prefix)] : [])].join(", ")} };`,
        ];
        return `if (${tag} === ${JSON.stringify(f.fieldName)}) { ${armBody.join(" ")} }`;
      });
      return [
        `if (typeof ${v} !== "object" || ${v} === null || Array.isArray(${v})) return undefined;`,
        `const ${o} = ${v} as Record<string, unknown>;`,
        `const ${tag} = Object.hasOwn(${o}, "tag") ? ${o}.tag : undefined;`,
        ...arms,
        `return undefined;`,
      ].join(" ");
    }
    if (t.kind === "list" || t.kind === "set") {
      const elemType = tsType(t.elem);
      return [
        `if (!Array.isArray(${v})) return undefined;`,
        `const ${res}: ${elemType}[] = new Array(${v}.length);`,
        ...(t.kind === "set" ? [`const ${seen} = new Set<${elemType}>();`] : []),
        `for (let ${i} = 0; ${i} < ${v}.length; ${i}++) {`,
        `if (!(${i} in ${v})) return undefined;`,
        `const ${r} = ${v}[${i}];`,
        `const ${item} = ${parse(r, t.elem, depth + 1)};`,
        `if (${item} === undefined) return undefined;`,
        ...(t.kind === "set" ? [`if (${seen}.has(${item})) return undefined; ${seen}.add(${item});`] : []),
        `${res}[${i}] = ${item};`,
        `}`,
        `return ${res};`,
      ].join(" ");
    }
    if (t.kind === "fun") {
      if (!exact) return fail("an event cannot carry a map; send a list of records instead");
      const keyType = keyOf(t);
      const resType = tsType(t.res);
      const mapType = tsType(t0);
      const keyOk = keyType.kind === "str" ? `${k}.startsWith("$")`
        : keyType.kind === "int" ? `/^(0|-?[1-9][0-9]*)$/.test(${k}) && Number.isSafeInteger(Number(${k}))`
        : `(${fields(keyType).map((f) => `${k} === ${JSON.stringify(f.fieldName)}`).join(" || ")})`;
      return [
        `if (typeof ${v} !== "object" || ${v} === null || Array.isArray(${v})) return undefined;`,
        `const ${o} = ${v} as Record<string, unknown>;`,
        `const ${res}: Record<string, ${resType}> = {};`,
        `for (const ${k} of Object.keys(${o})) {`,
        `if (!(${keyOk})) return undefined;`,
        `const ${r} = ${o}[${k}];`,
        `const ${item} = ${parse(r, t.res, depth + 1)};`,
        `if (${item} === undefined) return undefined;`,
        `${res}[${k}] = ${item};`,
        `}`,
        `return ${res} as ${mapType};`,
      ].join(" ");
    }
    return undefined;
  };
  const parse = (v: string, t0: Json, depth = 0, own = false): string => {
    const t = resolve(t0);
    // A secret is parsed as what it holds, and only then branded: this is one of the ways one is made (machine.ts).
    if (sealedSecret(t0)) {
      const fn = `parse_${typeName(typedef(t0.name))}`;
      const held = typedef(t0.name).type;
      const block = bodyOf("v", held, 0);
      if (!made.has(fn)) made.set(fn, `  const ${fn} = (v: unknown): ${tsType(t0)} | undefined => ${block !== undefined ? `((): Plain<${tsType(t0)}> | undefined => { ${block} })()` : `(${parse("v", held)})`} as unknown as ${tsType(t0)} | undefined;`);
      return `${fn}(${v})`;
    }
    if (t.kind === "int") return `typeof ${v} === "number" && Number.isSafeInteger(${v}) ? ${v} + 0 : undefined`;
    if (t.kind === "bool") return `typeof ${v} === "boolean" ? ${v} : undefined`;
    if (t.kind === "str") return `typeof ${v} === "string" ? ${v} : undefined`;
    if (t.kind === "sum" && !tagged(t)) return `(${fields(t).map((f) => `${v} === ${JSON.stringify(f.fieldName)}`).join(" || ")}) ? ${v} : undefined`;
    if (t0.kind === "const" && !own) {
      const fn = `parse_${typeName(typedef(t0.name))}`;
      if (!made.has(fn)) {
        const block = bodyOf("v", t0, 0);
        made.set(fn, block !== undefined
          ? `  const ${fn} = (v: unknown): ${tsType(t0)} | undefined => { ${block} };`
          : `  const ${fn} = (v: unknown): ${tsType(t0)} | undefined => ${parse("v", t0, 0, true)};`);
      }
      return `${fn}(${v})`;
    }
    const p = `v${depth}`;
    const block = bodyOf(p, t0, depth);
    if (block !== undefined) return `((${p}: unknown): ${tsType(t0)} | undefined => { ${block} })(${v})`;
    return fail(`a parameter of type ${t.kind} is not supported`);
  };
  return { parse, lines: () => [...made.values()] };
}

interface CodecOps {
  fields: (t: Json) => Json[];
  resolve: (t: Json) => Json;
  carriedBy: (t: Json, tag: string) => Json | undefined;
  tagged: (t: Json) => boolean;
  keyOf: (t: Json) => Json;
  needsCanon: (t: Json) => boolean;
}

function buildValueCodec({ fields, resolve, carriedBy, tagged, keyOf, needsCanon }: CodecOps) {
  /** A value from a Quint trace (ITF) as the generated TypeScript represents it. */
  const decode = (t0: Json, v: any): any => {
    const t = resolve(t0);
    if (t.kind === "int") {
      // A trace writes every integer as {"#bigint": "<digits>"}. One beyond 2^53 would be silently rounded by Number.
      const n = typeof v?.["#bigint"] === "string" ? BigInt(v["#bigint"]) : typeof v === "number" ? v : bigNumberInteger(v) ?? fail(`a trace holds ${JSON.stringify(v)} where an integer belongs`);
      const num = Number(n);
      return Number.isSafeInteger(num) ? num + 0
        : fail(`a simulated trace reached the integer ${n}, which is beyond 2^53 and so cannot be represented exactly in TypeScript; bound it with a guard`);
    }
    if (t.kind === "list") return v.map((x: any) => decode(t.elem, x));
    if (t.kind === "set") return v["#set"].map((x: any) => decode(t.elem, x));
    if (t.kind === "rec") {
      const out: Record<string, unknown> = {};
      for (const f of fields(t)) out[f.fieldName] = decode(f.fieldType, v[f.fieldName]);
      return out;
    }
    if (t.kind === "fun") {
      const out: Record<string, unknown> = {};
      const strKey = keyOf(t).kind === "str";
      for (const [k, x] of v["#map"] as [any, any][]) {
        const key = decode(t.arg, k);
        out[strKey ? "$" + key : key] = decode(t.res, x);
      }
      return out;
    }
    if (tagged(t)) {
      const carried = carriedBy(t, v.tag);
      return carried ? { tag: v.tag, ...decode(carried, v.value) } : { tag: v.tag };
    }
    return t.kind === "sum" ? v.tag : v;
  };
  /** The same value with every set in a fixed order, so that two sets compare equal however they were built. */
  const canon = (t0: Json, v: any): any => {
    const t = resolve(t0);
    if (t.kind === "int") return v + 0; // -0 (from 0 * -1, say) prints as 0 and is the same integer, but would compare unequal
    if (!needsCanon(t)) return v;
    if (t.kind === "list") return v.map((x: any) => canon(t.elem, x));
    if (t.kind === "set") {
      const elem = resolve(t.elem);
      if (elem.kind === "int") return (v as number[]).map((x) => x + 0).sort((a, b) => a - b);
      if (elem.kind === "bool") return (v as boolean[]).slice().sort((a, b) => Number(a) - Number(b));
      if (elem.kind === "str" || (elem.kind === "sum" && !tagged(elem)))
        return (v as string[]).slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return v.map((x: any) => { const c = canon(t.elem, x); return { c, k: JSON.stringify(c) }; })
        .sort((x: { k: string }, y: { k: string }) => (x.k < y.k ? -1 : x.k > y.k ? 1 : 0))
        .map((x: { c: any }) => x.c);
    }
    if (t.kind === "rec") {
      const out: Record<string, unknown> = {};
      for (const f of fields(t)) out[f.fieldName] = canon(f.fieldType, v[f.fieldName]);
      return out;
    }
    if (t.kind === "fun") {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v)) out[k] = canon(t.res, v[k]);
      return out;
    }
    if (tagged(t)) {
      const carried = carriedBy(t, v.tag);
      return carried ? { tag: v.tag, ...canon(carried, v) } : v;
    }
    return v;
  };
  return { decode, canon };
}

/** A type named Secret<Something> marks its values secret (SPEC.md, "Secrets"; gen/secrecy.ts). */
const SECRET = /^Secret[A-Z0-9_]/;

/**
 * `sealed` for the module Node runs, where a secret type is a brand (`Secret` in machine.ts) that only generated code
 * reads or makes; the prover's module, the harness and the checks spell it as what it holds.
 */
export function typeWalks(typedefs: Json[], module: string, prefix = "", sealed = false) {
  const fieldsCache = new WeakMap<object, Json[]>();
  const fields = (t: Json): Json[] => {
    let known = fieldsCache.get(t);
    if (known !== undefined) return known;
    if (t.kind === "rec" && t.fields.fields.some((f: Json) => f.fieldName === "__proto__"))
      fail("a record field cannot be called `__proto__`, which JavaScript reads as the object's prototype");
    fieldsCache.set(t, known = t.fields.fields);
    return known!;
  };
  // Quint sometimes names a type from a module imported under a name without that name; `base` finds it.
  const byName = new Map<string, Json>();
  const byBase = new Map<string, Json>();
  for (const d of typedefs) {
    if (!byName.has(d.name)) byName.set(d.name, d);
    if (d.base !== undefined && !byBase.has(d.base)) byBase.set(d.base, d);
  }
  const typedef = (n: string): Json => byName.get(n) ?? byBase.get(n) ?? fail(`unknown type ${n}`);
  const resolvedCache = new WeakMap<object, Json>();
  const resolve = (t: Json): Json => {
    if (t.kind !== "const") return t;
    let known = resolvedCache.get(t);
    if (known === undefined) resolvedCache.set(t, known = resolve(typedef(t.name).type));
    return known;
  };
  /** A type the spec names secret, directly or as another name for one. */
  const isSecret = (t: Json | undefined): boolean =>
    t?.kind === "const" && (SECRET.test(t.name.split("::").pop()) || SECRET.test(typedef(t.name).base ?? "") || isSecret(typedef(t.name).type));
  const shapes = new WeakMap<object, string>();
  /** Structural identity, so inferred types can be matched back to their names. */
  const shape = (t0: Json): string => {
    const t = resolve(t0);
    const known = shapes.get(t);
    if (known !== undefined) return known;
    const identity = structure(t);
    shapes.set(t, identity);
    return identity;
  };
  const structure = (t: Json): string => {
    if (t.kind === "rec") return `{${fields(t).map((f) => `${f.fieldName}:${shape(f.fieldType)}`).sort().join(",")}}`;
    if (t.kind === "sum") return `<${fields(t).map((f) => f.fieldName + (payload(f) ? shape(payload(f)) : "")).sort().join(",")}>`;
    if (t.kind === "list") return `[${shape(t.elem)}]`;
    if (t.kind === "set") return `(${shape(t.elem)})`;
    if (t.kind === "fun") return `${shape(t.arg)}=>${shape(t.res)}`;
    return t.kind;
  };
  const payloadCache = new WeakMap<object, Json | null>();
  /** The record a variant carries, if it carries one. */
  function payload(variant: Json): Json | undefined {
    const cached = payloadCache.get(variant);
    if (cached !== undefined) return cached ?? undefined;
    const t = variant.fieldType;
    if (t.kind === "tup" && !(t.fields.fields ?? []).length) {
      payloadCache.set(variant, null);
      return undefined;
    }
    const resolved = resolve(t);
    const carried = resolved.kind === "rec" ? resolved : fail(`variant ${variant.fieldName}: a variant may carry a record, as in ${variant.fieldName}({ amount: int }), and nothing else`);
    if (fields(carried).some((f) => f.fieldName === "tag")) fail(`variant ${variant.fieldName}: a field cannot be called \`tag\`, which is how the variant itself is recorded`);
    payloadCache.set(variant, carried);
    return carried;
  }
  const carriedMaps = new WeakMap<object, Map<string, Json | undefined>>();
  const carriedBy = (t: Json, tag: string) => {
    let map = carriedMaps.get(t);
    if (!map) {
      map = new Map();
      for (const f of fields(t)) map.set(f.fieldName, payload(f));
      carriedMaps.set(t, map);
    }
    return map.get(tag);
  };
  const taggedCache = new WeakMap<object, boolean>();
  /** A sum type is a plain string union unless some variant carries data; then it is a tagged union. */
  const tagged = (t: Json) => {
    if (t.kind !== "sum") return false;
    let known = taggedCache.get(t);
    if (known === undefined) taggedCache.set(t, known = fields(t).some((f) => payload(f)));
    return known;
  };
  const isScalar = (t: Json) => {
    const r = resolve(t);
    return r.kind === "int" || r.kind === "bool" || r.kind === "str" || (r.kind === "sum" && !tagged(r));
  };
  let defsByShape: Map<string, Json[]> | undefined;
  const namedCache = new Map<string, Json | undefined>();
  /**
   * The declared type with this structure, if there is one. TypeScript would accept either of two types with the same
   * fields, but Dafny would not, so a structure that two distinct types share is refused rather than guessed at. The same
   * type reached by two routes (imported directly and through another spec), or an alias of it, is not two types.
   */
  const named = (t: Json, kind?: string): Json | undefined => {
    const want = shape(t);
    const cacheKey = `${kind ?? ""}\0${want}`;
    if (namedCache.has(cacheKey)) return namedCache.get(cacheKey);
    if (!defsByShape) {
      defsByShape = new Map();
      for (const d of typedefs) {
        const s = shape(d.type);
        const list = defsByShape.get(s);
        if (list) list.push(d);
        else defsByShape.set(s, [d]);
      }
    }
    const bucket = defsByShape.get(want);
    if (!bucket) { namedCache.set(cacheKey, undefined); return undefined; }
    const found = kind ? bucket.filter((d) => d.type.kind === kind) : bucket;
    const real = found.filter((d) => d.type.kind !== "const");
    const distinct = [...new Map(real.map((d) => [`${d.module}.${d.base ?? d.name}`, d])).values()];
    if (distinct.length > 1) fail(`types ${distinct.map((d) => d.name).join(" and ")} have the same fields, so a value of either cannot be told apart from the other; give one of them a field of its own`);
    const result = distinct[0] ?? found[0];
    namedCache.set(cacheKey, result);
    return result;
  };
  /** A set's element type, refused unless it is a simple value: a set is an array that never holds the same value twice, which is only checkable for those. */
  const setElem = (t: Json): Json => (isScalar(t.elem) ? t.elem : fail("sets of records or lists are not supported; use a list"));
  const keyCache = new WeakMap<object, Json>();
  /**
   * A map's key type: an integer, a string or a plain variant. In TypeScript a map is an object, which makes every key
   * a string, so a string key is stored with a "$" in front (no key can then be a property every object has, such as
   * "constructor"), and a variant may not be named like one. The proof sees a Dafny `map` from the key type itself.
   */
  const keyOf = (t: Json): Json => {
    let known = keyCache.get(t);
    if (known !== undefined) return known;
    const k = resolve(t.arg);
    if (!isScalar(k) || k.kind === "bool") fail("a map's keys must be integers, strings or the variants of a type whose variants carry no data");
    const clash = k.kind === "sum" && fields(k).find((f) => f.fieldName in Object.prototype);
    if (clash) fail(`variant ${clash.fieldName} cannot be a map's key: every JavaScript object has a property of that name`);
    keyCache.set(t, known = k);
    return known;
  };
  /** A key as the generated object stores it. */
  const storedKey = (t: Json, k: string) => (keyOf(t).kind === "str" ? `"$" + ${k}` : k);
  const holdsSetCache = new WeakMap<object, boolean>();
  /** Whether a value of the type can hold a set: equality would compare it in order in the proof, where a set is a sequence. */
  const holdsSet = (t0: Json): boolean => {
    const t = resolve(t0);
    let known = holdsSetCache.get(t);
    if (known !== undefined) return known;
    known = t.kind === "set" || (t.kind === "list" && holdsSet(t.elem)) || (t.kind === "fun" && holdsSet(t.res))
      || (t.kind === "rec" && fields(t).some((f) => holdsSet(f.fieldType))) || (tagged(t) && fields(t).some((f) => !!payload(f) && holdsSet(payload(f)!)));
    holdsSetCache.set(t, known);
    return known;
  };
  const needsCanonCache = new WeakMap<object, boolean>();
  const needsCanon = (t0: Json): boolean => {
    const t = resolve(t0);
    let known = needsCanonCache.get(t);
    if (known !== undefined) return known;
    known = t.kind === "int" || t.kind === "set" || (t.kind === "list" && needsCanon(t.elem)) || (t.kind === "fun" && needsCanon(t.res))
      || (t.kind === "rec" && fields(t).some((f) => needsCanon(f.fieldType))) || (tagged(t) && fields(t).some((f) => !!payload(f) && needsCanon(payload(f)!)));
    needsCanonCache.set(t, known);
    return known;
  };
  let ownersByKey: Map<string, Json[]> | undefined;
  const ownerCache = new Map<string, Json>();
  /** The type a variant belongs to. */
  const ownerOf = (variant: string): Json => {
    const cached = ownerCache.get(variant);
    if (cached !== undefined) return cached;
    if (!ownersByKey) {
      ownersByKey = new Map();
      for (const d of typedefs) {
        if (d.type.kind !== "sum") continue;
        const aliasKey = d.alias ?? "";
        for (const f of fields(d.type)) {
          const k = `${aliasKey}\0${f.fieldName}`;
          const list = ownersByKey.get(k);
          if (list) list.push(d);
          else ownersByKey.set(k, [d]);
        }
      }
    }
    const parts = variant.split("::");
    const base = parts[parts.length - 1];
    const alias = parts.length > 1 ? parts[parts.length - 2] : "";
    const owners = ownersByKey.get(`${alias}\0${base}`) ?? [];
    const direct = (d: Json) => d.name.split("::").length === parts.length;
    const found = owners.find((d) => d.module === module) ?? owners.find(direct) ?? owners[0] ?? fail(`unknown variant ${variant}`);
    ownerCache.set(variant, found);
    return found;
  };

  // --- spellings -------------------------------------------------------------
  const typeName = (d: Json): string => (d.module === module ? prefix + d.name : `${d.module}_${d.base}`);
  const tsType = (t: Json): string => {
    if (sealed && isSecret(t)) return typeName(typedef(t.name));
    // An alias of int, bool or str is spelled as what it names: LemmaScript reads a comparison of such an alias with a
    // string literal as a test of a variant's tag.
    if (PRIMITIVE[resolve(t).kind]) return PRIMITIVE[resolve(t).kind];
    if (t.kind === "const") return typeName(typedef(t.name));
    if (t.kind === "list") return `${tsType(t.elem)}[]`;
    if (t.kind === "set") return `${tsType(setElem(t))}[]`;
    if (t.kind === "fun") return `Record<${tsType(keyOf(t))}, ${tsType(t.res)}>`;
    const d = named(t);
    return d ? typeName(d) : fail(`a ${t.kind} type is not in the Quint a spec may use (SPEC.md, "Supported Quint"); name it with \`type\` or use a supported one`);
  };
  /**
   * A type as a declaration spells it in the module Node runs: `tsType`, with each set marked. An array does not say
   * whether it may hold a value twice, and the Schema of gen/<name>.effect.vibe is read off these declarations (gen/vibe.ts).
   */
  const declared = (t: Json, own = false): string => {
    // What an event carries keeps the name the spec gave an integer or a string, so that one kind is not sent for another.
    if (own && t.kind === "const" && typedef(t.name).type.kind !== "const" && ["int", "str"].includes(typedef(t.name).type.kind)) return typeName(typedef(t.name));
    if (t.kind === "set") return `${SET_MARK} ${tsType(t)}`;
    if (t.kind === "list") return `${declared(t.elem)}[]`;
    if (t.kind === "fun") return `Record<${tsType(keyOf(t))}, ${declared(t.res)}>`;
    return tsType(t);
  };
  /** The TypeScript declaration of one of the module's own types; `marked` for the module Node runs, never for the prover's. */
  const declaration = (d: Json, marked = false): string => {
    const t = d.type;
    const spelled = marked ? declared : tsType;
    const variant = (f: Json) => `{ ${[`tag: ${JSON.stringify(f.fieldName)}`, ...(payload(f) ? fields(payload(f)).map((x: Json) => `${x.fieldName}: ${spelled(x.fieldType)}`) : [])].join("; ")} }`;
    const record = () => `{ ${fields(t).map((f) => `${f.fieldName}: ${spelled(f.fieldType)}`).join("; ")} }`;
    const literals = () => fields(t).map((f) => JSON.stringify(f.fieldName)).join(" | ");
    // A secret holds what its type declares, behind a brand of its own (`Secret` in machine.ts), on one line.
    if (sealed && isSecret({ kind: "const", name: d.name }))
      return `export type ${prefix}${d.name} = Secret<${JSON.stringify(`${d.module}.${d.name}`)}, ${tagged(t) ? fields(t).map(variant).join(" | ") : t.kind === "sum" ? literals() : t.kind === "rec" ? record() : PRIMITIVE[t.kind] ?? spelled(t)}>;`;
    if (tagged(t)) return `export type ${prefix}${d.name} =\n${fields(t).map((f) => `  | ${variant(f)}`).join("\n")};`;
    if (t.kind === "sum") return `export type ${prefix}${d.name} = ${literals()};`;
    if (t.kind === "rec") return `export interface ${prefix}${d.name} ${record()}`;
    // An integer or a string under a name of its own is told from every other, and still takes and gives a bare one.
    if (marked && (t.kind === "int" || t.kind === "str")) return `export type ${d.name} = ${PRIMITIVE[t.kind]} & { readonly ${FLAVOR}?: ${JSON.stringify(`${d.module}.${d.name}`)} };`;
    return `export type ${prefix}${d.name} = ${spelled(t)};`;
  };
  /** A type as the harness writes it: named types by the module that defines them. */
  const qType = (t: Json): string => {
    if (PRIMITIVE[t.kind]) return t.kind;
    if (t.kind === "list") return `List[${qType(t.elem)}]`;
    if (t.kind === "set") return `Set[${qType(t.elem)}]`;
    if (t.kind === "fun") return `(${qType(t.arg)} -> ${qType(t.res)})`;
    const d = t.kind === "const" ? typedef(t.name) : named(t);
    return d ? `${d.module === module ? "M" : `D_${d.module}`}::${d.base ?? d.name}` : fail("a type with no name");
  };

  // --- untrusted values --------------------------------------------------------
  /** Single-read validate-and-copy parsers for untrusted inputs (defeating TOCTOU getters without JSON round-trips). */
  const parsers = (exact = false) => buildParsers({ fields, typedef, resolve, payload, tagged, keyOf, typeName, tsType, sealedSecret: (t) => sealed && isSecret(t) }, exact);

  // --- values in a simulated trace -----------------------------------------------
  const { decode, canon } = buildValueCodec({ fields, resolve, carriedBy, tagged, keyOf, needsCanon });

  /** The shape needed to compare observations, preserving list order while ignoring the order of sets. */
  const comparison = (t0: Json): ComparisonShape => {
    const t = resolve(t0);
    if (t.kind === "set") return { set: comparison(setElem(t)) };
    if (t.kind === "list") return { list: comparison(t.elem) };
    if (t.kind === "fun") return { map: comparison(t.res) };
    if (t.kind === "rec") return { fields: Object.fromEntries(fields(t).map((f) => [f.fieldName, comparison(f.fieldType)])) };
    if (tagged(t)) return { variants: Object.fromEntries(fields(t).map((f) => [f.fieldName, payload(f) ? comparison(payload(f)) : { fields: {} }])) };
    if (t.kind === "sum" || PRIMITIVE[t.kind]) return "scalar";
    return fail(`a comparison of type ${t.kind} is not supported`);
  };

  return { isSecret, fields, typedef, resolve, shape, payload, tagged, isScalar, setElem, keyOf, storedKey, holdsSet, named, ownerOf, typeName, tsType, declared, declaration, qType, parsers, decode, canon, comparison };
}
export type Types = ReturnType<typeof typeWalks>;
