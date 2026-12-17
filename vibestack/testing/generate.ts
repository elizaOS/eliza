import type { Schema } from "effect";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig } from "../config.ts";
import { currentCheckMemo, withCheckMemo } from "../installed.ts";
import { areaDirs, dependencyFiles, fileDigest, lockSliceDigest, manifest as readManifest, packageFiles, packageManager, workspacePackages, writeWhole } from "../util.ts";
import type * as PropertiesModule from "./properties.ts";

// eslint-disable-next-line no-control-regex
export function genSchemaText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function genSchemaSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const genSchemaValueIdFields = new Set(["name", "export", "type", "kind", "source"])
const genSchemaValueSourceFields = new Set([])
export function genSchemaValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (genSchemaValueIdFields.has(field)) return genSchemaText(value)
    if (genSchemaValueSourceFields.has(field)) return genSchemaSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(genSchemaValue(item, depth + 1, seen, field))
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
      const clean = genSchemaText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (genSchemaValueIdFields.has(field) || genSchemaValueSourceFields.has(field)) ? field : clean
      const cleaned = genSchemaValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function genSchemaName(value: unknown): string {
  return typeof value === "string" ? genSchemaText(value) : ""
}

export const VERSION = 1;
const OUT = ".cache/generated/tests";

export interface Skipped { file: string; export: string; reason: string }
export interface Generated { written: string[]; unchanged: string[]; removed: string[]; skipped: Skipped[] }

interface ManifestFileEntry { source: string; hash: string; tests: number; size?: number }
interface Manifest { generator: number; inputHash?: string; files: Record<string, ManifestFileEntry>; skipped: Skipped[] }

const posix = (file: string) => file.split(path.sep).join("/");
const isFixture = (file: string) => /(?:^|\/)test\/fixtures?\//.test(file);

const BUST_PARAM = "vibestack-bust";
const bustRoots = new Map<string, readonly string[]>();
let bustSeq = 0;
let bustHookRegistered = false;
let nativeImporter: ((url: string) => Promise<Record<string, unknown>>) | undefined;

async function nativeImport(url: string): Promise<Record<string, unknown>> {
  if (!nativeImporter) {
    const loader = "data:text/javascript,export default (target) => import(target)";
    nativeImporter = ((await import(loader)) as { default: (target: string) => Promise<Record<string, unknown>> }).default;
  }
  return nativeImporter(url);
}

function insideRoot(roots: readonly string[], file: string): boolean {
  for (const dir of roots) {
    const rel = path.relative(dir, file);
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) && !/(?:^|[/\\])node_modules(?:[/\\]|$)/.test(rel)) return true;
  }
  return false;
}

function ensureBustHook() {
  if (bustHookRegistered) return;
  bustHookRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      if (!context.parentURL?.includes(`${BUST_PARAM}=`) || !resolved.url.startsWith("file:")) return resolved;
      const bust = new URL(context.parentURL).searchParams.get(BUST_PARAM);
      if (!bust) return resolved;
      const roots = bustRoots.get(bust);
      if (!roots) return resolved;
      const target = new URL(resolved.url);
      if (target.searchParams.get(BUST_PARAM) === bust) return resolved;
      if (!insideRoot(roots, fileURLToPath(target))) return resolved;
      target.searchParams.set(BUST_PARAM, bust);
      return { ...resolved, url: target.href };
    },
  });
}

function resolveTestingSpecifier(root: string): string | undefined {
  try {
    createRequire(path.join(root, "package.json")).resolve("vibestack/testing");
    return "vibestack/testing";
  } catch {
    return undefined;
  }
}

/**
 * The spec tree a package's gen/ is generated from: its own, or else the nearest above it in its workspace or
 * repository, whose generation mirrors into it the modules of the areas it owns (units.ts, `mirrorGen`).
 */
function specTree(dir: string): string | undefined {
  for (let at = dir; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, loadConfig(at).spec.dir))) return at;
    if (["pnpm-workspace.yaml", ".git"].some((f) => fs.existsSync(path.join(at, f))) || at === path.dirname(at)) return undefined;
  }
}

/**
 * Whether the package in `root` tests the adapter generated from `source`: the package its spec's area belongs to does,
 * as its owner or a companion (util.ts, `areaDirs`), and the spec tree's root tests those of no owner. A copy in any
 * other gen/, as the root's of each owner's area, is that package's to test.
 */
function ownsAdapter(root: string): (source: string) => boolean {
  const tree = specTree(root);
  if (!tree) return () => true;
  const at = posix(path.relative(tree, root));
  return (source) => {
    const dirs = areaDirs(tree, source);
    return (dirs.length ? dirs : [""]).includes(at);
  };
}

function generationFingerprint(root: string, testingPackage: string | undefined, testingEntry: string, adapters: readonly string[]): { hash?: string; hasVibe: boolean } {
  const hash = createHash("sha256").update(JSON.stringify([
    "gen-tests-v3", VERSION, process.versions.node, testingPackage ?? testingEntry, adapters,
  ]));
  let hasVibe = false;
  let linkFound = false;
  const updateFile = (abs: string, label: string) => {
    hash.update(`${label}\0${fileDigest(abs)}\0`);
  };
  const scanFiles = (from: string, list: readonly string[]): boolean => {
    for (const file of list) {
      if (/\.vibex?$/.test(file)) hasVibe = true;
      if (linkFound && hasVibe) return true;
      if (!linkFound) updateFile(path.join(from, file), file);
    }
    return false;
  };
  const workspaces = workspacePackages(root);
  for (const { directory: from, name } of workspaces) {
    const pkg = readManifest(from);
    if ([pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies, pkg.peerDependencies].some((deps) =>
      Object.values(deps ?? {}).some((version) => typeof version === "string" && version.startsWith("link:")))) {
      linkFound = true;
    }
    hash.update(JSON.stringify(name));
    const own = name === ".";
    const keep = (file: string) => /\.(?:[cm]?[jt]sx?|vibex?|json)$/.test(file) && !/(?:^|\/)\.|\.d(?:\.vibe)?\.[cm]?ts$/.test(file) && (own
      ? (file === "package.json" || file === "tsconfig.json" || (file.startsWith("src/") && !isFixture(file)))
      : (!file.startsWith("test/") && !file.startsWith("spec/") && !file.startsWith("gen/")));
    if (scanFiles(from, own ? packageFiles(from, keep) : dependencyFiles(from, keep))) return { hash: undefined, hasVibe: true };
    const genDir = path.join(from, "gen");
    if (fs.existsSync(genDir)) {
      const top = fs.readdirSync(genDir, { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.endsWith(".qnt"))
        .map((e) => `gen/${e.name}`)
        .sort();
      if (scanFiles(from, top)) return { hash: undefined, hasVibe: true };
    }
  }
  if (!linkFound) {
    const { lock } = packageManager(root);
    if (lock) hash.update(`__lock__\0${lockSliceDigest(lock, workspaces.map((w) => w.directory))}\0`);
  }
  return { hash: linkFound ? undefined : hash.digest("hex"), hasVibe };
}

function readCachedResult(out: string, manifestFile: string, inputHash: string | undefined): Generated | undefined {
  if (!inputHash || !fs.existsSync(manifestFile)) return undefined;
  let saved: Manifest;
  try {
    saved = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as Manifest;
  } catch {
    return undefined;
  }
  if (saved.generator !== VERSION || saved.inputHash !== inputHash || !saved.files || !Array.isArray(saved.skipped)) return undefined;
  if (saved.skipped.some((entry) => genSchemaText(entry.export) === "*")) return undefined;
  const expected = Object.keys(saved.files).sort();
  const actual = fs.globSync("**/*.test.ts", { cwd: out }).map(posix).sort();
  if (actual.length !== expected.length || actual.some((file, index) => file !== expected[index])) return undefined;
  for (const file of expected) {
    const stat = fs.statSync(path.join(out, file), { throwIfNoEntry: false });
    const entry = saved.files[file];
    if (!stat?.isFile() || (entry.size !== undefined && stat.size !== entry.size)) return undefined;
  }
  return { written: [], unchanged: expected, removed: [], skipped: saved.skipped };
}

function pruneEmptySubdirs(rootDir: string, current: string) {
  for (let dir = current; dir !== rootDir && dir.startsWith(rootDir + path.sep); dir = path.dirname(dir)) {
    try {
      if (fs.readdirSync(dir).length > 0) break;
      fs.rmdirSync(dir);
    } catch {
      break;
    }
  }
}

export async function generateTests(packageDir: string, preGlobbedSources?: readonly string[]): Promise<Generated> {
  const root = path.resolve(packageDir), out = path.join(root, OUT);
  const manifestFile = path.join(out, "manifest.json");
  const glob = (pattern: string) => fs.globSync(pattern, { cwd: root }).map(posix).filter((file) => !isFixture(file)).sort();
  const sources = preGlobbedSources ? [...preGlobbedSources] : glob("src/**/*.{schema,contract}.{ts,vibe}");
  // The Schemas a generated Effect adapter exports for its spec's types (gen/vibe.ts), read off the line that lists them,
  // of each adapter this package owns, its spec read off the line that names it.
  const owns = ownsAdapter(root);
  const adapterFiles = (() => {
    const byModule = new Map<string, string>();
    for (const file of glob("gen/*.effect.vibe")) byModule.set(file.replace(/\.effect\.vibe$/, ""), file);
    for (const file of glob("gen/*.effect.ts")) byModule.set(file.replace(/\.effect\.ts$/, ""), file);
    return [...byModule.values()].sort();
  })();
  const adapters = adapterFiles.flatMap((file) => {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    const listed = text.match(/^export const Schemas = \{ (.+) \};?$/m);
    const source = text.match(/^\/\/ GENERATED from (.+?) by vibestack\/spec\.ts\./m)?.[1];
    const typed = path.join(root, file.replace(/\.effect\.(?:ts|vibe)$/, ".ts"));
    const checks = new Set(fs.existsSync(typed) ? [...fs.readFileSync(typed, "utf8").matchAll(/^export type ([\w$]+) = Checked</gm)].map((found) => genSchemaText(found[1]!)) : []);
    return listed && (!source || owns(source)) ? [{ file, schemas: listed[1].split(",").map((entry) => genSchemaText(entry.split(":")[0]!)).filter((name) => name && !checks.has(name)) }] : [];
  });
  const storeFiles = glob("gen/*.store.ts").filter((file) => {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    if (!/^export const StandardSchemas = \{/m.test(text)) return false;
    const source = text.match(/^\/\/ GENERATED from (.+?) by vibestack\/spec\.ts\./m)?.[1];
    return !source || owns(source);
  });
  if (!sources.length && !adapters.length && !storeFiles.length) {
    const result: Generated = { written: [], unchanged: [], removed: [], skipped: [] };
    if (fs.existsSync(out)) {
      for (const file of fs.globSync("**/*.test.ts", { cwd: out }).map(posix).sort()) {
        const full = path.join(out, file);
        fs.rmSync(full);
        pruneEmptySubdirs(out, path.dirname(full));
        result.removed.push(file);
      }
      const emptyManifest = `${JSON.stringify({ generator: VERSION, files: {}, skipped: [] }, null, 2)}\n`;
      if (!fs.existsSync(manifestFile) || fs.readFileSync(manifestFile, "utf8") !== emptyManifest) writeWhole(manifestFile, emptyManifest);
    }
    return result;
  }
  const testingPackage = resolveTestingSpecifier(root);
  const testingEntry = path.join(import.meta.dirname, `index${path.extname(import.meta.filename)}`);
  const plainPropertiesEntry = path.join(import.meta.dirname, `plain-properties${path.extname(import.meta.filename)}`);
  const owned = [...adapters.map((adapter) => adapter.file), ...storeFiles];
  const { hash: inputHash, hasVibe } = currentCheckMemo()
    ? generationFingerprint(root, testingPackage, testingEntry, owned)
    : withCheckMemo(() => generationFingerprint(root, testingPackage, testingEntry, owned));
  const cached = readCachedResult(out, manifestFile, inputHash);
  if (cached) return cached;

  const result: Generated = { written: [], unchanged: [], removed: [], skipped: [] };
  const files = new Map<string, ManifestFileEntry>();

  const emit = (file: string, source: string, hash: string, tests: number, lines: (from: From) => string[]) => {
    const target = path.join(out, file);
    const from = (to: string) => posix(path.relative(path.dirname(target), to));
    const text = [`// Generated by vibestack/testing/generate.ts v${VERSION} from ${source} (sha256 ${hash}); do not edit.`, ...lines(from), ""].join("\n");
    files.set(file, { source, hash, tests, size: Buffer.byteLength(text, "utf8") });
    if (fs.existsSync(target) && fs.readFileSync(target, "utf8") === text) return void result.unchanged.push(file);
    writeWhole(target, text);
    result.written.push(file);
  };
  type From = (file: string) => string;
  const importing = (from: From, what: string, file: string) => `import ${what} from ${JSON.stringify(from(file))};`;
  const importingTesting = (from: From, what: string) =>
    testingPackage ? `import ${what} from ${JSON.stringify(testingPackage)};` : importing(from, what, testingEntry);

  if (sources.length) {
    if (hasVibe) {
      let register: string | undefined;
      try {
        register = createRequire(path.join(root, "package.json")).resolve("vibelang/register");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "MODULE_NOT_FOUND")) throw error;
      }
      if (register) await import(pathToFileURL(register).href);
    }
    const { Arbitrary, Effect, Schema: EffectSchema } = await import("effect");
    let propertiesModule: typeof PropertiesModule | undefined;
    const arbitraryOf = (schema: Schema.Schema<unknown>, skip: (reason: string) => void) => {
      try {
        Effect.runSync(Arbitrary.sampleEffect(Arbitrary.schema(schema), { count: 1, seed: 1 }).pipe(Effect.mapError((refused) =>
          new Error(`its filters refused all ${refused.discards} values tried`))));
        return true;
      } catch (error) {
        skip(`no value can be generated for it: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    };
    ensureBustHook();
    const cacheBust = `${inputHash ?? Date.now()}-${++bustSeq}`;
    const realRoot = (() => { try { return fs.realpathSync(root); } catch { return root; } })();
    const roots = [root, ...(realRoot !== root ? [realRoot] : [])];
    bustRoots.set(cacheBust, roots);
    let loadedSources: { source: string; hash: string; module: Record<string, unknown> | undefined; error: unknown }[];
    try {
      loadedSources = await Promise.all(sources.map(async (source) => {
        const hash = fileDigest(path.join(root, source)).slice(0, 16);
        try {
          const module = await nativeImport(`${pathToFileURL(path.join(root, source)).href}?${BUST_PARAM}=${cacheBust}`);
          return { source, hash, module, error: undefined };
        } catch (error) {
          return { source, hash, module: undefined, error };
        }
      }));
    } finally {
      bustRoots.delete(cacheBust);
    }
    for (const { source, hash, module, error } of loadedSources) {
      const skip = (name: string, reason: string) => void result.skipped.push({ file: source, export: name, reason });
      if (!module) {
        skip("*", `the module does not load: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const names = Object.keys(module).sort(), testFile = `${source.replace(/\.\w+$/, "")}.test.ts`;
      const subject = (from: From) => importing(from, "* as subject", path.join(root, source));
      if (/\.schema\.\w+$/.test(source)) {
        const schemas = names.filter((name) => EffectSchema.isSchema(module[name]) && arbitraryOf(module[name] as Schema.Schema<unknown>, (reason) => skip(name, reason)));
        if (!schemas.length) skip("*", names.some((name) => EffectSchema.isSchema(module[name])) ? "no value can be generated for any schema it exports" : "the module exports no Effect Schema");
        else emit(testFile, source, hash, schemas.length * 2, (from) => [
          `import { describe } from "vitest";`, importingTesting(from, "{ schemaTests }"), subject(from), "",
          `describe(${JSON.stringify(source)}, () => {`, ...schemas.map((name) => `  schemaTests(${JSON.stringify(name)}, subject[${JSON.stringify(name)}]);`), "});",
        ]);
      } else {
        propertiesModule ??= await import("./properties.ts");
        const { declared, isContract } = propertiesModule;
        const contracts = names.filter((name) => isContract(module[name]));
        const tests = contracts.flatMap((name) => {
          const properties = Object.entries(declared(module[name] as never)).flatMap(([property, check]) => check ? [property] : []);
          if (!properties.length) skip(name, "the contract declares no property: deterministic, idempotent, invariant or inverse");
          return properties.map((property) => `  contractTest(${JSON.stringify(name)}, subject[${JSON.stringify(name)}], ${JSON.stringify(property)});`);
        });
        if (!tests.length) skip("*", contracts.length ? "no contract it exports declares a property" : "the module exports no contract({ … })");
        else emit(testFile, source, hash, tests.length, (from) => [
          `import { describe } from "vitest";`, importingTesting(from, "{ contractTest }"), subject(from), "",
          `describe(${JSON.stringify(source)}, () => {`, ...tests, "});",
        ]);
      }
    }
  }

  for (const { file, schemas } of adapters) emit(`${file.replace(/\.(?:ts|vibe)$/, "")}.test.ts`, file, fileDigest(path.join(root, file)).slice(0, 16), schemas.length * 2, (from) => [
    `import { describe } from "vitest";`, importingTesting(from, "{ schemaTests }"), importing(from, "{ Schemas }", path.join(root, file)), "",
    `describe(${JSON.stringify(file)}, () => {`, ...schemas.map((name) => `  schemaTests(${JSON.stringify(name)}, Schemas[${JSON.stringify(name)}]);`), "});",
  ]);

  for (const file of storeFiles) emit(`${file.replace(/\.ts$/, "")}.test.ts`, file, fileDigest(path.join(root, file)).slice(0, 16), 4, (from) => [
    importing(from, "{ describeStoreProperties }", plainPropertiesEntry),
    importing(from, "* as store", path.join(root, file)),
    "",
    `describeStoreProperties(${JSON.stringify(file)}, store);`,
  ]);

  if (fs.existsSync(out)) for (const file of fs.globSync("**/*.test.ts", { cwd: out }).map(posix).sort()) {
    if (files.has(file)) continue;
    const full = path.join(out, file);
    fs.rmSync(full);
    pruneEmptySubdirs(out, path.dirname(full));
    result.removed.push(file);
  }
  for (const list of [result.written, result.unchanged]) list.sort();
  const manifest = `${JSON.stringify({ generator: VERSION, ...(inputHash ? { inputHash } : {}), files: Object.fromEntries([...files].sort(([a], [b]) => a < b ? -1 : 1)), skipped: result.skipped }, null, 2)}\n`;
  if (!fs.existsSync(manifestFile) || fs.readFileSync(manifestFile, "utf8") !== manifest) writeWhole(manifestFile, manifest);
  return result;
}

export async function main(packageDir = ".", preGlobbedSources?: readonly string[]) {
  const { written, unchanged, removed, skipped } = await generateTests(packageDir, preGlobbedSources);
  const said = (s: Skipped) => `  ${s.file}${genSchemaText(s.export) === "*" ? "" : `, ${genSchemaText(s.export)}`}: ${s.reason}`;
  const modules = skipped.filter((s) => genSchemaText(s.export) === "*"), exports = skipped.filter((s) => genSchemaText(s.export) !== "*");
  if (modules.length) throw new Error(`generated tests: ${modules.length} ${modules.length === 1 ? "module gets" : "modules get"} no test; make each declare what can be tested, or rename it:\n${modules.concat(exports).map(said).join("\n")}`);
  console.log(`generated tests: ${written.length} written, ${unchanged.length} unchanged, ${removed.length} removed, ${exports.length} skipped${exports.length ? ", which get no test:" : ""}`);
  for (const s of exports) console.log(said(s));
}
