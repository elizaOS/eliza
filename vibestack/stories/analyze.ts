import { createHash } from "node:crypto";
import { existsSync, globSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import type * as TS from "typescript";
import { isExcludedSpecPath, loadConfig } from "../config.ts";
import { specName } from "../parse.ts";
import { formatStamp } from "../run.ts";
import { fileCitationSpans, fileCitations, owner, tsApi } from "../util.ts";

/** A value in a metadata file that only running it would give, such as JSX or a function. */
const dynamic = Symbol("dynamic");

// eslint-disable-next-line no-control-regex
export function storyText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

export function storySource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "")
}

const STORY_FIELDS = new Set([]);

export function storyValue(value: unknown, seen: WeakMap<object, unknown> = new WeakMap(), field?: string): unknown {
  // Keys only: every string value round-trips verbatim (whitespace, line
  // breaks, ZWNJ/ZWJ included). Non-plain values pass through,
  // cycles/shared references stay shared via the memo, colliding keys
  // keep the first value, and __proto__ lands as an own property.
  if (typeof value === "string") return field !== undefined && STORY_FIELDS.has(field) ? storyText(value) : value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return seen.get(value);
    const items: unknown[] = [];
    seen.set(value, items);
    for (const item of value) items.push(storyValue(item, seen, field));
    return items;
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return seen.get(value);
    const plain: Record<string, unknown> = {};
    seen.set(value, plain);
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const name = storyText(key);
      if (Object.hasOwn(plain, name)) continue;
      Object.defineProperty(plain, name, { value: storyValue(item, seen, name), enumerable: true, writable: true, configurable: true });
    }
    return plain;
  }
  return value;
}

export function storyName(value: unknown): string {
  return typeof value === "string" ? storyText(value) : ""
}

export interface Prop {
  name: string;
  kind: "boolean" | "number" | "string" | "union" | "function" | "node" | "object" | "array" | "unknown";
  required: boolean;
  options?: (string | number | boolean)[];
  default?: unknown;
  description?: string;
}
type Values = Record<string, unknown>;
/** A `<Component>.meta.ts(x)` as far as it can be read without running it (meta.ts, `ComponentMeta`). */
interface Meta {
  file: string;
  args: Values;
  examples: Record<string, Values>;
  states: Record<string, Values>;
  /** As written: a pair of numbers, when the file is right. */
  bounds: Values;
  /** Whether `args` holds more than was read: a spread, a computed name or a call. */
  open: boolean;
  /** The props its schema covers, when it has one. */
  schema?: string[];
  decorator: boolean;
  play: string[];
  /** Fields `ComponentMeta` does not have, which nothing reads. */
  extra: string[];
}
/** A hand-written `<Component>.stories.tsx`: its stories replace generated ones of the same name. */
interface Manual { file: string; id?: string; title?: string; exports: string[] }
interface Model { spec: string; module: string; state: string; events: string[]; file: string; prop?: string; initial: unknown }
export interface Found {
  name: string;
  file: string;
  line: number;
  description: string;
  package: string;
  props: Prop[];
  meta?: Meta;
  manual?: Manual;
  model?: Model;
  /** Why its `@model` tag gave no model: the spec it names has no generated state to show. */
  unlinked?: string;
  design: string[];
  /** The props it only inherits: declared by a library or the DOM, not in the project's source. */
  inherited: string[];
  /** The component this one only works inside, when its file is named after another of its exports. */
  part?: string;
  /** Sorted unique capitalized JSX component names rendered in this component's body. */
  children?: string[];
  /** Deduplicated spec citations found in this component's source file. */
  citations?: { spec: string; heading: string }[];
  /** Sorted unique value identifiers imported from `gen/*.ts` or `gen/*.effect.vibe` in this file. */
  uses?: string[];
}

/** The package a directory belongs to: the nearest `package.json` above it. */
export function packageOf(dir: string, observe?: (file: string) => void): { name: string; dir: string } {
  const file = join(dir, "package.json");
  observe?.(file);
  if (existsSync(file)) return { name: storyName(JSON.parse(storySource(readFileSync(file, "utf8"))).name) || basename(dir), dir };
  return dirname(dir) === dir ? { name: basename(dir), dir } : packageOf(dirname(dir), observe);
}

export function componentSpec(own: string, observe?: (file: string) => void): { root?: string; specDir: string } {
  for (const dir of ancestors(own)) {
    const manifest = join(dir, "package.json");
    const config = join(dir, "vibestack.json");
    if (!existsSync(manifest) && !existsSync(config) && !existsSync(join(dir, "spec"))) continue;
    observe?.(manifest);
    observe?.(config);
    const specDir = loadConfig(dir).spec.dir;
    if (existsSync(join(dir, specDir)) || existsSync(config)) return { root: dir, specDir };
  }
  return { specDir: "spec" };
}

/**
 * The generated module of `spec`: in the component's own package, or, for a shared package such as a component
 * library, in the spec's owner, else the root's (SPEC.md, "One spec tree").
 */
export const modelFile = (abs: string, spec: string, observe?: (file: string) => void, ownDir?: string): string | undefined => {
  // Paths keep their original spelling for filesystem access; only the
  // spec comparison/tag reading uses the normalised form, with the plain
  // spelling as a fallback when the decorated path is not on disk.
  const own = ownDir ?? packageOf(dirname(abs)).dir;
  const { root, specDir } = componentSpec(own, observe);
  const plainSpec = storyText(spec).replace(/^\.\//, "");
  spec = spec.replace(/^\.\//, "");
  if (!plainSpec.startsWith(specDir + "/") || !plainSpec.endsWith(".md")) return undefined;
  let name: string;
  try { name = specName(plainSpec, specDir) + ".ts"; } catch { return undefined; }
  if (root) {
    const source = [join(root, spec), join(root, plainSpec)].find((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
    observe?.(join(root, plainSpec));
    if (!source || isExcludedSpecPath(plainSpec, loadConfig(root).spec)) return undefined;
  }
  const dir = root && owner(root, plainSpec, observe);
  const candidates = [join(own, "gen", name), ...(root && dir ? [join(root, dir, "gen", name)] : []), ...(root ? [join(root, "gen", name)] : [])];
  return candidates.find((file) => {
    observe?.(file);
    return existsSync(file);
  });
};
const ancestors = (dir: string): string[] => (dirname(dir) === dir ? [dir] : [dir, ...ancestors(dirname(dir))]);
export const modelTags = (text: string) => [...new Set([...storySource(text).matchAll(/@model\s+(\S+)/g)].map((m) => storyText(m[1])))];

const skippedSource = /(^|\/)(node_modules|\.[^/]+)\/|\.(test|spec|stories|meta)\.tsx?$|\.d\.ts$/;
export const isComponentSource = (file: string) => storyText(file).endsWith(".tsx") && !skippedSource.test(storyText(file));

const EXCLUDED_DIRS = ["**/node_modules/**", "**/dist/**", "**/generated/**", "**/.git/**", "**/.cache/**", "**/.vibe/**", "**/storybook-static/**"];

/** The component files the globs name, sorted: never tests, stories, metadata or anything installed. */
export function sources(root: string, globs: string[]): string[] {
  // Glob results come from disk: keep their original spelling for the
  // returned paths, normalising only inside the component comparison.
  return globSync(globs, { cwd: root, exclude: EXCLUDED_DIRS }).map((file) => file.replaceAll("\\", "/")).filter(isComponentSource).sort().map((file) => join(root, file));
}

/** Plain order of text, the same on every machine. */
export const compare = (a: string, b: string) => Number(a > b) - Number(a < b);

/** Where `<name>.meta.ts(x)` or `<name>.stories.ts(x)` would stand beside a component. */
const sibling = (abs: string, name: string, kind: "meta" | "stories") => ["tsx", "ts"].map((ext) => join(dirname(abs), `${name}.${kind}.${ext}`));

/** The files beside a component that change its stories, present or not: metadata, hand-written stories, its model. */
export function beside(abs: string, names: string[], sourceText?: string): string[] {
  names = names.map((name) => storyText(name));
  sourceText = sourceText === undefined ? undefined : storySource(sourceText);
  const content = sourceText ?? (existsSync(abs) ? readFileSync(abs, "utf8") : undefined);
  const models = content ? [...new Set(modelTags(content).flatMap((spec) => {
    const file = modelFile(abs, spec);
    return file ? [file] : [];
  }))] : [];
  return [...names.flatMap((name) => [...sibling(abs, name, "meta"), ...sibling(abs, name, "stories")]), ...models];
}

/**
 * Builds Programs over a project's components, their metadata and their models. Each reuses what the last
 * one parsed, so a rebuild reads only the files that changed.
 */
export type Lookup = [kind: "file" | "directory", file: string] | [kind: "manifest" | "realpath", file: string, value: string];
interface Imports { files: string[]; lookups: Lookup[] }

export function programs(root: string, configs: Map<string, string | undefined>, configLookups: Lookup[]) {
  const ts = tsApi();
  const rel = (file: string) => relative(root, file).replaceAll("\\", "/");
  const fail = (problem: TS.Diagnostic) => {
    throw new Error(ts.flattenDiagnosticMessageText(problem.messageText, "\n"));
  };
  const given = ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: fail,
    readDirectory: () => [],
    directoryExists(dir) {
      const exists = ts.sys.directoryExists(dir);
      if (!exists) configLookups.push(["directory", rel(dir)]);
      return exists;
    },
    realpath(file) {
      const resolved = ts.sys.realpath!(file);
      if (resolved !== file) configLookups.push(["realpath", rel(file), rel(resolved)]);
      return resolved;
    },
    fileExists(file) {
      const exists = ts.sys.fileExists(file);
      if (!exists) configs.set(file, undefined);
      return exists;
    },
    readFile(file) {
      const content = ts.sys.readFile(file);
      configs.set(file, content);
      if (content !== undefined) {
        const resolved = ts.sys.realpath!(file);
        if (resolved !== file) {
          configs.set(resolved, content);
          configLookups.push(["realpath", rel(file), rel(resolved)]);
        }
      }
      return content;
    },
  })!.options;
  const options: TS.CompilerOptions = { ...given, jsx: given.jsx ?? ts.JsxEmit.ReactJSX, noEmit: true, skipLibCheck: true };
  const host = ts.createCompilerHost(options, true);
  const parse = host.getSourceFile;
  const parsed = new Map<string, { stamp: string; file: TS.SourceFile | undefined }>();
  host.getSourceFile = (name, ...rest) => {
    const stat = statSync(name, { bigint: true, throwIfNoEntry: false });
    const stamp = stat ? formatStamp(stat) : "";
    if (parsed.get(name)?.stamp !== stamp) parsed.set(name, { stamp, file: parse(name, ...rest) });
    return parsed.get(name)!.file;
  };
  const imports = new Map<string, Imports>();
  const installed = (file: string) => /(^|[\\/])node_modules([\\/]|$)/.test(file);
  const links = new Map<string, string | undefined>();
  let moduleCache = ts.createModuleResolutionCache(host.getCurrentDirectory(), host.getCanonicalFileName, options);
  const projectModuleCache = new Map<string, { result: TS.ResolvedModuleWithFailedLookupLocations; deps: string[]; probes: Lookup[] }>();
  let activeValid: ((lookup: Lookup) => boolean) | undefined;
  let activeRead: ((file: string) => string | undefined) | undefined;
  host.resolveModuleNameLiterals = (literals, from, redirected, options, source) => {
    const dependencies = new Set<string>();
    const probes = new Map<string, Lookup>();
    const record = (op: Lookup) => probes.set(op[0] + "\0" + op[1], op);
    const owned = (file: string, onLookup: (op: Lookup) => void = record): string | undefined => {
      if (!installed(file)) return file;
      const pkg = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)(?=[\\/]|$)/.exec(file)?.[1];
      if (!pkg) return;
      if (!links.has(pkg)) {
        const resolved = ts.sys.realpath!(pkg);
        links.set(pkg, installed(resolved) ? undefined : resolved);
      }
      const target = links.get(pkg);
      if (!target) return;
      onLookup(["realpath", rel(pkg), rel(target)]);
      return target + file.slice(pkg.length);
    };
    const internal = !owned(from);
    const fromDir = dirname(from);
    const modules = literals.map((literal) => {
      const mode = ts.getModeForUsageLocation(source, literal, options);
      if (internal) return ts.resolveModuleName(literal.text, from, options, host, moduleCache, redirected, mode);
      const cacheKey = redirected ? undefined : `${fromDir}\0${literal.text}\0${mode ?? ""}`;
      const cached = cacheKey ? projectModuleCache.get(cacheKey) : undefined;
      if (
        cached
        && (!activeValid || cached.probes.every(activeValid))
        && cached.deps.every((dep) => (activeRead ? activeRead(dep) !== undefined : existsSync(dep)))
      ) {
        for (const dep of cached.deps) dependencies.add(dep);
        for (const op of cached.probes) record(op);
        return cached.result;
      }
      const literalProbes = new Map<string, Lookup>();
      const recordLiteral = (op: Lookup) => {
        literalProbes.set(op[0] + "\0" + op[1], op);
        record(op);
      };
      const ownedLiteral = (file: string) => owned(file, recordLiteral);
      const observing: TS.ModuleResolutionHost = {
        ...host,
        fileExists(file) {
          const exists = host.fileExists(file);
          const input = !exists && ownedLiteral(file);
          if (input) recordLiteral(["file", rel(input)]);
          return exists;
        },
        directoryExists(dir) {
          const exists = ts.sys.directoryExists(dir);
          const input = !exists && ownedLiteral(dir);
          if (input) recordLiteral(["directory", rel(input)]);
          else if (!exists && /[\\/]node_modules(?:[\\/]@[^\\/]+)?(?:[\\/][^\\/]+)?$/.test(dir)) recordLiteral(["directory", rel(dir)]);
          return exists;
        },
        readFile(file) {
          const text = host.readFile(file);
          const input = text !== undefined && ownedLiteral(file);
          if (input && text !== undefined) recordLiteral(["manifest", rel(input), createHash("sha1").update(text).digest("hex")]);
          return text;
        },
        realpath(file) {
          const resolved = ts.sys.realpath!(file);
          if (resolved !== file && !installed(resolved)) recordLiteral(["realpath", rel(file), rel(resolved)]);
          return resolved;
        },
      };
      const result = ts.resolveModuleName(literal.text, from, options, observing, undefined, redirected, mode);
      const file = result.resolvedModule?.resolvedFileName;
      const input = file && ownedLiteral(file);
      const deps: string[] = [];
      if (file && input) {
        dependencies.add(file);
        dependencies.add(input);
        deps.push(file);
        if (input !== file) deps.push(input);
      }
      if (cacheKey) projectModuleCache.set(cacheKey, { result, deps, probes: [...literalProbes.values()] });
      return result;
    });
    if (!internal) imports.set(from, { files: [...dependencies], lookups: [...probes.values()] });
    return modules;
  };
  let last: TS.Program | undefined;
  return (files: string[], reset: boolean, readSource?: (file: string) => string | undefined, valid?: (lookup: Lookup) => boolean) => {
    activeRead = readSource;
    activeValid = valid;
    if (reset || !valid) {
      links.clear();
      projectModuleCache.clear();
      moduleCache = ts.createModuleResolutionCache(host.getCurrentDirectory(), host.getCanonicalFileName, options);
    }
    if (reset) imports.clear();
    const metas = [...new Set(files.map(dirname))].flatMap((dir) => readdirSync(dir).filter((name) => /\.meta\.tsx?$/.test(name)).map((name) => join(dir, name)));
    const models = files.flatMap((file) => beside(file, [], readSource?.(file)).filter((input) => input.endsWith(".ts") && existsSync(input)));
    last = ts.createProgram({ rootNames: [...new Set([...files, ...metas, ...models])], options, host, oldProgram: reset ? undefined : last });
    return { program: last, imports };
  };
}

const key = (ts: typeof TS, name: TS.PropertyName) => (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : undefined);
const declared = (ts: typeof TS, file: TS.SourceFile, name: string) =>
  file.statements.flatMap((s) => (ts.isVariableStatement(s) ? [...s.declarationList.declarations] : [])).find((d) => d.name.getText() === name);
const exported = (ts: typeof TS, s: TS.Statement) => ts.canHaveModifiers(s) && ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

function bare(ts: typeof TS, node: TS.Expression): TS.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
  return node;
}

function literal(ts: typeof TS, given: TS.Expression | undefined, seen = new Set<TS.Node>()): unknown {
  if (!given) return undefined;
  const node = bare(ts, given);
  if (seen.has(node)) return dynamic;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return node.kind === ts.SyntaxKind.TrueKeyword;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    seen.add(node);
    const n = literal(ts, node.operand, seen);
    seen.delete(node);
    return typeof n === "number" ? -n : dynamic;
  }
  if (ts.isArrayLiteralExpression(node)) {
    seen.add(node);
    const items = node.elements.map((el) => literal(ts, el, seen));
    seen.delete(node);
    return items.includes(dynamic) ? dynamic : items;
  }
  if (ts.isObjectLiteralExpression(node)) {
    seen.add(node);
    const result = Object.fromEntries(
      node.properties.flatMap((p): [PropertyKey, unknown][] => {
        const name = p.name && key(ts, p.name);
        return name === undefined ? [[dynamic, true]] : [[name, ts.isPropertyAssignment(p) ? literal(ts, p.initializer, seen) : ts.isShorthandPropertyAssignment(p) ? literal(ts, p.name, seen) : dynamic]];
      }),
    );
    seen.delete(node);
    return result;
  }
  if (!ts.isIdentifier(node)) return dynamic;
  const named = declared(ts, node.getSourceFile(), node.text)?.initializer;
  if (!named) return node.text === "undefined" ? undefined : dynamic;
  seen.add(node);
  const resolved = literal(ts, named, seen);
  seen.delete(node);
  return resolved;
}

const record = (value: unknown): Values => (value && typeof value === "object" && !Array.isArray(value) ? (value as Values) : {});
const records = (value: unknown) => Object.fromEntries(Object.entries(record(value)).map(([name, v]) => [name, record(v)]));

const FIELDS = ["args", "examples", "states", "bounds", "schema", "decorator", "play"];

function readMeta(ts: typeof TS, checker: TS.TypeChecker, file: TS.SourceFile): Meta | undefined {
  const node = declared(ts, file, "meta")?.initializer;
  const object = node && bare(ts, node);
  if (!object || !ts.isObjectLiteralExpression(object)) return undefined;
  const meta = record(literal(ts, object));
  const schema = object.properties.find((p) => p.name && key(ts, p.name) === "schema");
  const covered = schema && checker.getTypeAtLocation(schema).getProperty("Type");
  return {
    file: file.fileName,
    args: record(meta.args),
    examples: records(meta.examples),
    states: records(meta.states),
    bounds: record(meta.bounds),
    open: meta.args === dynamic || dynamic in record(meta.args),
    schema: schema && (covered ? checker.getTypeOfSymbol(covered).getProperties().map((p) => p.name) : []),
    decorator: "decorator" in meta,
    play: Object.keys(record(meta.play)),
    extra: Object.keys(meta).filter((name) => !FIELDS.includes(name)),
  };
}

function readManual(ts: typeof TS, built: TS.Program, file: string): Manual {
  const source = built.getSourceFile(file) ?? ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const main = record(literal(ts, source.statements.find(ts.isExportAssignment)?.expression));
  const names = source.statements.flatMap((s) => (!exported(ts, s) ? [] : ts.isVariableStatement(s) ? s.declarationList.declarations.map((d) => d.name.getText()) : ts.isFunctionDeclaration(s) && s.name ? [s.name.text] : []));
  return { file, id: typeof main.id === "string" ? main.id : undefined, title: typeof main.title === "string" ? main.title : undefined, exports: names };
}

function readModel(ts: typeof TS, checker: TS.TypeChecker, file: TS.SourceFile, spec: string): { model: Model; state: TS.Type } | undefined {
  const namespace = checker.getSymbolAtLocation(file);
  if (!namespace) return;
  const exports = new Map(checker.getExportsOfModule(namespace).map((s) => [s.name, s]));
  const initial = exports.get("initial");
  const event = exports.get("Event");
  if (!initial) return undefined;
  const state = checker.getTypeOfSymbol(initial);
  const events = event ? checker.getDeclaredTypeOfSymbol(event) : undefined;
  const names = (events?.isUnion() ? events.types : events ? [events] : []).flatMap((t) => {
    const tag = t.getProperty("type");
    const of = tag && checker.getTypeOfSymbol(tag);
    return of?.isStringLiteral() ? [of.value] : [];
  });
  return { model: { spec, module: basename(file.fileName, ".ts"), state: checker.typeToString(state), events: names, file: file.fileName, initial: literal(ts, declared(ts, file, "initial")?.initializer) }, state };
}

function shape(ts: typeof TS, checker: TS.TypeChecker, type: TS.Type, text: string): Pick<Prop, "kind" | "options"> {
  const whole = checker.getNonNullableType(type);
  const parts = whole.isUnion() ? whole.types : [whole];
  const all = (flags: TS.TypeFlags) => parts.every((t) => t.flags & flags);
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return { kind: "unknown" };
  if (whole.getCallSignatures().length) return { kind: "function" };
  if (checker.isArrayType(whole) || checker.isTupleType(whole)) return { kind: "array" };
  if (parts.some((t) => /^(ReactElement|ReactPortal|Element)$/.test((t.aliasSymbol ?? t.symbol)?.name ?? ""))) return { kind: "node" };
  if (all(ts.TypeFlags.BooleanLike) && (parts.some((t) => Boolean(t.flags & ts.TypeFlags.Boolean))
    || (parts.some((t) => checker.typeToString(t) === "true") && parts.some((t) => checker.typeToString(t) === "false")))) return { kind: "boolean" };
  if (all(ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral | ts.TypeFlags.BooleanLiteral)) {
    const options = parts.map((t) => (t.isLiteral() ? (t.value as string | number) : checker.typeToString(t) === "true"));
    const at = (option: unknown) => {
      const found = new RegExp(`(?<![\\w-])${String(option).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).exec(text);
      return found ? found.index : Infinity;
    };
    return { kind: "union", options: options.sort((a, b) => at(a) - at(b) || (typeof a === "number" && typeof b === "number" ? a - b : compare(String(a), String(b)))) };
  }
  if (all(ts.TypeFlags.NumberLike)) return { kind: "number" };
  if (all(ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike)) return { kind: "string" };
  return { kind: all(ts.TypeFlags.Object | ts.TypeFlags.Intersection) ? "object" : "unknown" };
}

function body(ts: typeof TS, decl: TS.Declaration): TS.FunctionDeclaration | TS.FunctionExpression | TS.ArrowFunction | undefined {
  let node: TS.Node | undefined = ts.isVariableDeclaration(decl) ? decl.initializer : decl;
  while (node && ts.isExpression(node)) {
    const unwrapped = bare(ts, node);
    if (!ts.isCallExpression(unwrapped)) {
      node = unwrapped;
      break;
    }
    node = unwrapped.arguments[0];
  }
  return node && (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) ? node : undefined;
}

const GEN_MODULE = /(?:^|\/)gen\/[^/]+\.(?:ts|effect\.vibe)$/;

function readCitations(ts: typeof TS, file: TS.SourceFile, specDir: string) {
  const spans = fileCitationSpans(file.fileName, file.text, specDir);
  const header = file.statements[0]?.getStart(file) ?? 0;
  return (decl: TS.Declaration) => {
    const statement = ts.findAncestor(decl, ts.isStatement) ?? decl;
    const citations = new Map<string, { spec: string; heading: string }>();
    for (const { start, citation: { spec, heading } } of spans) {
      if (start >= header && (start < statement.pos || start >= statement.end)) continue;
      citations.set(`${spec}\0${heading}`, { spec, heading });
    }
    return [...citations.values()];
  };
}

function genUses(ts: typeof TS, file: TS.SourceFile): string[] {
  const names = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!GEN_MODULE.test(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) names.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) names.add(bindings.name.text);
    else for (const element of bindings.elements) if (!element.isTypeOnly) names.add(element.propertyName?.text ?? element.name.text);
  }
  return [...names].sort(compare);
}

function jsxChildren(ts: typeof TS, decl: TS.Declaration, self: string, specDir: string, citations: NonNullable<Found["citations"]>): string[] {
  const root = body(ts, decl)?.body;
  if (!root) return [];
  const names = new Set<string>();
  const visit = (node: TS.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr) || attr.name.getText() !== "data-story") continue;
        const input = attr.initializer;
        const value = input && ts.isJsxExpression(input) ? input.expression : input;
        if (!value || !ts.isStringLiteralLike(value)) continue;
        for (const { spec, heading } of fileCitations("data-story", value.text, specDir)) {
          if (value.text === `${spec}, "${heading}"` && !citations.some((c) => c.spec === spec && c.heading === heading)) citations.push({ spec, heading });
        }
      }
      const tag = node.tagName;
      const name = ts.isIdentifier(tag) ? tag.text : ts.isPropertyAccessExpression(tag) && tag.name.text !== "Fragment" ? tag.getText() : "";
      if (/^[A-Z]/.test(name) && name !== "Fragment" && name !== self) names.add(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return [...names].sort(compare);
}

function variantDefaults(ts: typeof TS, decl: TS.Node | undefined): Values {
  const call = decl && ts.findAncestor(decl, (n): n is TS.CallExpression => ts.isCallExpression(n) && n.expression.getText() === "cva");
  return record(record(literal(ts, call?.arguments[1])).defaultVariants);
}

export const STATE = /^(disabled|loading|error|invalid)$/;

export function analyze(built: TS.Program, abs: string): Found[] {
  const ts = tsApi();
  const checker = built.getTypeChecker();
  const file = built.getSourceFile(abs);
  const module = file && checker.getSymbolAtLocation(file);
  if (!file || !module) return [];
  const own = (d: TS.Declaration) => !built.isSourceFileFromExternalLibrary(d.getSourceFile()) && !built.isSourceFileDefaultLibrary(d.getSourceFile());
  const pkg = packageOf(dirname(abs));
  const { specDir } = componentSpec(pkg.dir);
  const gens = new Map<string, TS.SourceFile | undefined>();
  const genFor = (spec: string) => {
    if (!gens.has(spec)) {
      const model = modelFile(abs, spec, undefined, pkg.dir);
      gens.set(spec, model ? built.getSourceFile(model) : undefined);
    }
    return gens.get(spec);
  };
  const citationsOf = readCitations(ts, file, specDir);
  const uses = genUses(ts, file);

  const found = checker.getExportsOfModule(module).flatMap((exportOf): Found[] => {
    const symbol = exportOf.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exportOf) : exportOf;
    const decl = symbol.valueDeclaration;
    if (!/^[A-Z]/.test(exportOf.name) || !decl || decl.getSourceFile() !== file) return [];
    const signature = checker.getTypeOfSymbolAtLocation(symbol, decl).getCallSignatures()[0];
    if (!signature || !/Element|ReactNode|^any$/.test(checker.typeToString(signature.getReturnType()))) return [];

    const tags = (name: string) => symbol.getJsDocTags(checker).filter((t) => t.name === name).map((t) => ts.displayPartsToString(t.text).trim());
    const metaSource = sibling(abs, exportOf.name, "meta").map((path) => built.getSourceFile(path)).find(Boolean);
    const meta = metaSource && readMeta(ts, checker, metaSource);
    const manual = sibling(abs, exportOf.name, "stories").find(existsSync);
    const modelTagList = tags("model");
    const spec = modelTagList.length === 1 ? modelTagList[0].split(/\s+/)[0].replace(/^\.\//, "") : undefined;
    const gen = spec ? genFor(spec) : undefined;
    const { model, state } = (gen && spec ? readModel(ts, checker, gen, spec) : undefined) ?? {};

    const binding = body(ts, decl)?.parameters[0]?.name;
    const taken = new Map((binding && ts.isObjectBindingPattern(binding) ? binding.elements : []).filter((e) => !e.dotDotDotToken).map((e) => [(e.propertyName ?? e.name).getText(), e.initializer]));
    const mentioned = new Set([...Object.keys(meta?.args ?? {}), ...Object.values(meta?.examples ?? {}).flatMap((example) => Object.keys(example)), ...Object.keys(meta?.bounds ?? {}), ...(meta?.schema ?? [])]);
    const first = signature.parameters[0];
    const symbols = (first ? checker.getPropertiesOfType(checker.getTypeOfSymbolAtLocation(first, decl)) : [])
      .filter((p) => p.name === "children" || taken.has(p.name) || mentioned.has(p.name) || STATE.test(p.name) || p.declarations?.some(own));
    symbols.sort((a, b) => {
      const left = a.valueDeclaration ?? a.declarations?.[0];
      const right = b.valueDeclaration ?? b.declarations?.[0];
      return compare(left?.getSourceFile().fileName ?? "", right?.getSourceFile().fileName ?? "")
        || (left?.pos ?? 0) - (right?.pos ?? 0) || compare(a.name, b.name);
    });
    const props = symbols.map((p): Prop => {
      const type = checker.getTypeOfSymbolAtLocation(p, decl);
      const at = p.declarations?.find(own);
      const written = at && ts.isPropertySignature(at) && at.type ? checker.getTypeFromTypeNode(at.type).aliasSymbol?.declarations?.[0] : undefined;
      const preset = taken.get(p.name) ? literal(ts, taken.get(p.name)) : variantDefaults(ts, at)[p.name];
      if (model && checker.getNonNullableType(type) === state) model.prop ??= p.name;
      const description = ts.displayPartsToString(p.getDocumentationComment(checker));
      return {
        name: p.name,
        ...shape(ts, checker, type, (written ?? at)?.getText() ?? ""),
        required: !(p.flags & ts.SymbolFlags.Optional),
        ...(preset !== undefined && preset !== dynamic ? { default: preset } : {}),
        ...(description ? { description } : {}),
      };
    });
    const citations = citationsOf(decl);
    const children = jsxChildren(ts, decl, exportOf.name, specDir, citations);
    const unlinked = modelTagList.length === 0 || model ? undefined
      : !spec ? `use exactly one @model tag with the path of a spec under ${specDir}/`
      : gen ? `@model ${spec} has no state to show: ${basename(gen.fileName)} exports no \`initial\`; name the spec whose model holds what it shows`
      : `@model ${spec} cannot find its spec or generated module. Check the path under ${specDir}/, run pnpm gen and rerun the story check`;
    return [{
      name: exportOf.name,
      file: abs,
      line: file.getLineAndCharacterOfPosition(decl.getStart()).line + 1,
      description: ts.displayPartsToString(symbol.getDocumentationComment(checker)),
      package: pkg.name,
      props,
      meta,
      manual: manual ? readManual(ts, built, manual) : undefined,
      model,
      ...(unlinked ? { unlinked } : {}),
      design: tags("design"),
      inherited: symbols.filter((p) => !p.declarations?.some(own)).map((p) => p.name),
      ...(children.length ? { children } : {}),
      ...(citations.length ? { citations } : {}),
      ...(uses.length ? { uses } : {}),
    }];
  });
  const whole = basename(abs).replace(/\.tsx?$/, "");
  return found.some((c) => c.name === whole) ? found.map((c) => (c.name === whole ? c : { ...c, part: whole })) : found;
}
