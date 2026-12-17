import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

interface Job { cwd: string; args: string[] }
type Said = { ready: true } | { stream: "stdout" | "stderr"; chunk: string } | { status: number; retire?: true };

interface SourceFileLike {
  getFilePath(): string;
  getFullText(): string;
  isDeclarationFile(): boolean;
  getReferencedSourceFiles(): SourceFileLike[];
  getImportDeclarations(): unknown[];
  getExportDeclarations(): { hasModuleSpecifier(): boolean }[];
}

interface ProjectLike {
  createSourceFile(filePath: string, text: string, options?: { overwrite?: boolean }): SourceFileLike;
  removeSourceFile(sourceFile: SourceFileLike): boolean;
  getSourceFile(filePath: string): SourceFileLike | undefined;
  addSourceFileAtPath(filePath: string): SourceFileLike;
  resolveSourceFileDependencies(): SourceFileLike[];
}

interface TsLike {
  convertCompilerOptionsFromJson(jsonOptions: unknown, basePath: string): { options: Record<string, unknown>; errors: unknown[] };
}

interface TsMorphModule {
  Project: new (options?: Record<string, unknown>) => ProjectLike;
  ScriptTarget: { ESNext: number };
  ts: TsLike;
}

type LscOptions = Record<string, unknown> & {
  "string-semantics": string;
  "proof-dir": string | null;
};

interface LscModules {
  extractModule(sourceFile: SourceFileLike, options: LscOptions, validateDependency: (dep: SourceFileLike) => void): unknown;
  resolveModule(raw: unknown): unknown;
  narrowModule(resolved: unknown): unknown;
  autoHavocModule(narrowed: unknown): unknown;
  transformModuleDafny(typed: unknown): { typesFile?: { decls: unknown[] }; defFile: { decls: unknown[] } };
  peepholeModule(mod: { decls: unknown[] }, backend: string): { decls: unknown[] };
  emitDafnyFile(merged: { decls: unknown[] }, basename: string, options: LscOptions): string;
  dafnyGen(genPath: string, dfyPath: string, text: string): void;
  DEFAULT_OPTIONS: LscOptions;
  findUp(fileName: string, fromPath: string, fromIsDirectory?: boolean): string | null;
  parseFileOptions(sourceText: string, source: string): Record<string, unknown>;
  parseOptionValue(key: string, raw: unknown, source: string): unknown;
  resolveDafnyArtifactDir(sourcePath: string, configFile: string | null, options: LscOptions): string;
  resolveOptions(explicit: Record<string, unknown>, source: string): LscOptions;
  validateOptions(raw: unknown, source: string): Record<string, unknown>;
  tsMorph: TsMorphModule;
}

// eslint-disable-next-line no-control-regex
export function lscCmdText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function lscCmdSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const lscCmdValueIdFields = new Set(["command", "backend", "flag", "type", "kind", "source"])
const lscCmdValueSourceFields = new Set([])
export function lscCmdValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (lscCmdValueIdFields.has(field)) return lscCmdText(value)
    if (lscCmdValueSourceFields.has(field)) return lscCmdSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(lscCmdValue(item, depth + 1, seen, field))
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
      const clean = lscCmdText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (lscCmdValueIdFields.has(field) || lscCmdValueSourceFields.has(field)) ? field : clean
      const cleaned = lscCmdValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function lscCmdName(value: unknown): string {
  return typeof value === "string" ? lscCmdText(value) : ""
}

const loadLsc = (() => {
  let pending: Promise<LscModules> | undefined;
  return () => pending ??= (async (): Promise<LscModules> => {
    const pkgFile = fs.realpathSync(fileURLToPath(import.meta.resolve("lemmascript/package.json")));
    const distDir = path.join(path.dirname(pkgFile), "tools", "dist");
    const loadDist = <T>(name: string) => import(pathToFileURL(path.join(distDir, name)).href) as Promise<T>;
    const tsMorph = createRequire(pkgFile)("ts-morph") as TsMorphModule;
    const [extract, resolve, narrow, autohavoc, transform, peephole, dafnyEmit, dafnyCommands, config] = await Promise.all([
      loadDist<{ extractModule: LscModules["extractModule"] }>("extract.js"),
      loadDist<{ resolveModule: LscModules["resolveModule"] }>("resolve.js"),
      loadDist<{ narrowModule: LscModules["narrowModule"] }>("narrow.js"),
      loadDist<{ autoHavocModule: LscModules["autoHavocModule"] }>("autohavoc.js"),
      loadDist<{ transformModuleDafny: LscModules["transformModuleDafny"] }>("transform.js"),
      loadDist<{ peepholeModule: LscModules["peepholeModule"] }>("peephole.js"),
      loadDist<{ emitDafnyFile: LscModules["emitDafnyFile"] }>("dafny-emit.js"),
      loadDist<{ dafnyGen: LscModules["dafnyGen"] }>("dafny-commands.js"),
      loadDist<{
        DEFAULT_OPTIONS: LscModules["DEFAULT_OPTIONS"];
        findUp: LscModules["findUp"];
        parseFileOptions: LscModules["parseFileOptions"];
        parseOptionValue: LscModules["parseOptionValue"];
        resolveDafnyArtifactDir: LscModules["resolveDafnyArtifactDir"];
        resolveOptions: LscModules["resolveOptions"];
        validateOptions: LscModules["validateOptions"];
      }>("config.js"),
    ]);
    return {
      extractModule: extract.extractModule,
      resolveModule: resolve.resolveModule,
      narrowModule: narrow.narrowModule,
      autoHavocModule: autohavoc.autoHavocModule,
      transformModuleDafny: transform.transformModuleDafny,
      peepholeModule: peephole.peepholeModule,
      emitDafnyFile: dafnyEmit.emitDafnyFile,
      dafnyGen: dafnyCommands.dafnyGen,
      DEFAULT_OPTIONS: config.DEFAULT_OPTIONS,
      findUp: config.findUp,
      parseFileOptions: config.parseFileOptions,
      parseOptionValue: config.parseOptionValue,
      resolveDafnyArtifactDir: config.resolveDafnyArtifactDir,
      resolveOptions: config.resolveOptions,
      validateOptions: config.validateOptions,
      tsMorph,
    };
  })();
})();

const MAX_SHARED_PROJECTS = 4;
const PROJECT_RESET_USES = 256;
const MAX_GEN_CACHE_ENTRIES = 32;
const MAX_GEN_CACHE_BYTES = 16 * 1024 * 1024;
const TS_FILE = /\.[cm]?tsx?$/i;

const sharedProjects = new Map<string, { project: ProjectLike; uses: number }>();
const genCache = new Map<string, string>();
let genCacheBytes = 0;

function getGenCached(key: string): string | undefined {
  const hit = genCache.get(key);
  if (hit === undefined) return undefined;
  genCache.delete(key);
  genCache.set(key, hit);
  return hit;
}

function putGenCached(key: string, value: string) {
  if (value.length > MAX_GEN_CACHE_BYTES) return;
  const prev = genCache.get(key);
  if (prev !== undefined) {
    genCacheBytes -= prev.length;
    genCache.delete(key);
  }
  while (genCache.size >= MAX_GEN_CACHE_ENTRIES || genCacheBytes + value.length > MAX_GEN_CACHE_BYTES) {
    const oldest = genCache.keys().next().value;
    if (oldest === undefined) break;
    genCacheBytes -= genCache.get(oldest)!.length;
    genCache.delete(oldest);
  }
  genCache.set(key, value);
  genCacheBytes += value.length;
}

function getSharedProject(lsc: LscModules, key: string, compilerOptions: Record<string, unknown>): ProjectLike {
  let entry = sharedProjects.get(key);
  if (entry && entry.uses < PROJECT_RESET_USES) {
    entry.uses++;
    sharedProjects.delete(key);
    sharedProjects.set(key, entry);
    return entry.project;
  }
  if (entry) sharedProjects.delete(key);
  if (sharedProjects.size >= MAX_SHARED_PROJECTS) {
    const oldest = sharedProjects.keys().next().value;
    if (oldest !== undefined) sharedProjects.delete(oldest);
  }
  const project = new lsc.tsMorph.Project({ compilerOptions, skipAddingFilesFromTsConfig: true });
  entry = { project, uses: 1 };
  sharedProjects.set(key, entry);
  return project;
}

function loadConfigFresh(lsc: LscModules, sourcePath: string, configPath?: string): { explicit: Record<string, unknown>; configFile: string | null; raw: string } {
  const configFile = configPath ? path.resolve(configPath) : lsc.findUp("lemmascript.json", sourcePath);
  if (!configFile) return { explicit: {}, configFile: null, raw: "" };
  if (!fs.existsSync(configFile)) throw new Error(`${configFile}: config file not found`);
  const raw = fs.readFileSync(configFile, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${configFile}: invalid JSON (${err instanceof Error ? err.message : String(err)})`, { cause: err });
  }
  return { explicit: lsc.validateOptions(parsed, configFile), configFile, raw };
}

function effectiveOptionsFresh(lsc: LscModules, sourcePath: string, sourceText: string, configPath?: string) {
  const loaded = loadConfigFresh(lsc, sourcePath, configPath);
  const fileOptions = lsc.parseFileOptions(sourceText, sourcePath);
  const options = lsc.resolveOptions({ ...loaded.explicit, ...fileOptions }, sourcePath);
  return { options, configFile: loaded.configFile, configRaw: loaded.raw };
}

function stringModelValidator(lsc: LscModules, source: SourceFileLike, options: LscOptions, configPath?: string) {
  const seen = new Set<SourceFileLike>();
  return (start: SourceFileLike) => {
    const pending: SourceFileLike[] = [start];
    while (pending.length > 0) {
      const dependency = pending.pop()!;
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      pending.push(...dependency.getReferencedSourceFiles());
      if (dependency === source || dependency.isDeclarationFile()) continue;
      const { options: imported } = effectiveOptionsFresh(lsc, dependency.getFilePath(), dependency.getFullText(), configPath);
      if (imported["string-semantics"] !== options["string-semantics"]) {
        throw new Error(`${source.getFilePath()}: string-semantics=${options["string-semantics"]} differs from `
          + `${dependency.getFilePath()} (string-semantics=${imported["string-semantics"]}); `
          + "use the same string model across source dependencies");
      }
    }
  };
}

function guardRelocatedDafnyProof(sourceDir: string, artifactDir: string, base: string, targetDfyPath: string) {
  if (path.resolve(sourceDir) === path.resolve(artifactDir) || fs.existsSync(targetDfyPath)) return;
  const legacyPaths = [
    path.join(sourceDir, `${base}.dfy`),
    path.join(sourceDir, `${base}.dfy.base`),
    path.join(sourceDir, `${base}.dfy.merged`),
  ].filter((p) => fs.existsSync(p));
  if (legacyPaths.length === 0) return;
  throw new Error(`proof-dir maps '${base}' to ${artifactDir}, but existing proof state would be left behind:\n`
    + legacyPaths.map((p) => `  ${p}`).join("\n")
    + `\nMove the hand-written .dfy to ${targetDfyPath}, inspect or remove stale .dfy.base/.dfy.merged files, then rerun. The .dfy.gen file is regeneratable.`);
}

function readStringSemantics(lsc: LscModules, content: string): string {
  const headers = [...content.matchAll(/^\/\/ lsc options:(.*)$/gm)];
  if (headers.length > 1) {
    throw new Error("generated header: duplicate lsc options header (string-semantics must be unambiguous)");
  }
  let model = lsc.DEFAULT_OPTIONS["string-semantics"];
  let seen = false;
  for (const token of (headers[0]?.[1] ?? "").trim().split(/\s+/).filter(Boolean)) {
    const eq = token.indexOf("=");
    const key = eq < 0 ? token : token.slice(0, eq);
    if (key !== "string-semantics") continue;
    if (seen) throw new Error("generated header: duplicate string-semantics option");
    seen = true;
    model = String(lsc.parseOptionValue(key, eq < 0 ? "" : token.slice(eq + 1), "generated header"));
  }
  return model;
}

function splitLinesWithEol(text: string): string[] {
  const lines: string[] = [];
  for (let i = 0; i < text.length;) {
    const nl = text.indexOf("\n", i);
    if (nl < 0) {
      lines.push(text.slice(i));
      break;
    }
    lines.push(text.slice(i, nl + 1));
    i = nl + 1;
  }
  return lines;
}

function additionsOnlyFast(lsc: LscModules, genPath: string, dfyPath: string, genText: string): boolean {
  for (const filePath of [genPath, dfyPath]) {
    if (!fs.existsSync(filePath)) {
      console.error(`ERROR: cannot verify additions-only diff; file does not exist: ${filePath}`);
      return false;
    }
  }
  const dfyText = fs.readFileSync(dfyPath, "utf8");
  try {
    const generated = readStringSemantics(lsc, genText);
    const proof = readStringSemantics(lsc, dfyText);
    if (proof !== generated) {
      throw new Error(`proof string-semantics=${proof} differs from generated string-semantics=${generated}`);
    }
  } catch (error) {
    console.error(`ERROR: ${path.basename(dfyPath)}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  if (genText === dfyText) return true;
  const genLines = splitLinesWithEol(genText);
  const dfyLines = splitLinesWithEol(dfyText);
  let gi = 0;
  for (let di = 0; di < dfyLines.length && gi < genLines.length; di++) {
    if (dfyLines[di] === genLines[gi]) gi++;
  }
  if (gi === genLines.length) return true;
  const dfyRemaining = new Set(dfyLines);
  const missing: string[] = [];
  missing.push(genLines[gi]);
  for (let k = gi + 1; k < genLines.length && missing.length < 5; k++) {
    if (!dfyRemaining.has(genLines[k])) missing.push(genLines[k]);
  }
  console.error(`WARNING: ${path.basename(dfyPath)} has modifications to generated lines (not additions-only):`);
  for (const line of missing) console.error(`  -${line.endsWith("\n") ? line.slice(0, -1) : line}`);
  return false;
}

const PATH_BEARING_TS_OPTIONS = new Set([
  "baseUrl", "paths", "rootDir", "rootDirs", "typeRoots", "outDir", "outFile",
  "declarationDir", "tsBuildInfoFile", "mapRoot", "sourceRoot", "plugins",
]);
const MAY_HAVE_IMPORT = /\b(?:import|export)\b[^;\n]*\bfrom\b|^\s*import\s+["']/m;

function parseIsolatedSingleFileTsConfig(absPath: string, tsConfigPath: string | null): { raw: string; optionsKey: string; rawOptions: Record<string, unknown> } | undefined {
  if (!tsConfigPath || path.dirname(tsConfigPath) !== path.dirname(absPath)) return undefined;
  let raw: string;
  let parsed: unknown;
  try {
    raw = fs.readFileSync(tsConfigPath, "utf8");
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const cfg = parsed as Record<string, unknown>;
  if (cfg.extends !== undefined || cfg.include !== undefined || cfg.exclude !== undefined || cfg.references !== undefined) return undefined;
  if (!Array.isArray(cfg.files) || cfg.files.length !== 1 || typeof cfg.files[0] !== "string") return undefined;
  if (path.resolve(path.dirname(tsConfigPath), cfg.files[0]) !== absPath) return undefined;
  const dir = path.dirname(absPath);
  const baseName = path.basename(absPath);
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (entry !== baseName && TS_FILE.test(entry)) return undefined;
    }
  } catch {
    return undefined;
  }
  const rawOptions = (cfg.compilerOptions && typeof cfg.compilerOptions === "object" && !Array.isArray(cfg.compilerOptions))
    ? cfg.compilerOptions as Record<string, unknown>
    : {};
  for (const key of Object.keys(rawOptions)) {
    if (PATH_BEARING_TS_OPTIONS.has(key)) return undefined;
  }
  if (rawOptions.types !== undefined && (!Array.isArray(rawOptions.types) || rawOptions.types.length > 0)) return undefined;
  return { raw, optionsKey: JSON.stringify(rawOptions), rawOptions };
}

function emitFromSourceFile(lsc: LscModules, sourceFile: SourceFileLike, basename: string, options: LscOptions, configPath?: string): string {
  const validateDependency = stringModelValidator(lsc, sourceFile, options, configPath);
  validateDependency(sourceFile);
  const raw = lsc.extractModule(sourceFile, options, validateDependency);
  const resolved = lsc.resolveModule(raw);
  const typed = lsc.autoHavocModule(lsc.narrowModule(resolved));
  let { typesFile, defFile } = lsc.transformModuleDafny(typed);
  if (typesFile) typesFile = lsc.peepholeModule(typesFile, "dafny");
  defFile = lsc.peepholeModule(defFile, "dafny");
  const allDecls = [...(typesFile?.decls ?? []), ...defFile.decls];
  return lsc.emitDafnyFile({ ...defFile, decls: allDecls }, basename, options);
}

async function answer(rawArgs: string[]): Promise<number> {
  const args = [...rawArgs];
  let backend = "dafny";
  const backendIdx = args.findIndex((a) => lscCmdText(a).startsWith("--backend="));
  if (backendIdx >= 0) {
    const val = lscCmdText(args[backendIdx]).split("=")[1];
    if (val !== "lean" && val !== "dafny") {
      console.error(`Unknown backend: ${val}. Use --backend=lean or --backend=dafny`);
      return 1;
    }
    backend = val;
    args.splice(backendIdx, 1);
  }
  let configPath: string | undefined;
  const configIdx = args.findIndex((a) => lscCmdText(a).startsWith("--config="));
  if (configIdx >= 0) {
    configPath = args[configIdx].slice("--config=".length);
    if (!configPath) {
      console.error("Invalid --config: expected a path after '='");
      return 1;
    }
    args.splice(configIdx, 1);
  }
  const stray = args.find((a) => lscCmdText(a).startsWith("-"));
  if (stray) {
    console.error(`Unknown flag: ${stray} (flags take the form --flag=value, e.g. --backend=dafny)`);
    return 1;
  }
  const [rawCmd, filePath] = args;
  const cmd = rawCmd === undefined ? undefined : lscCmdText(rawCmd);
  if (!cmd || !filePath) {
    console.error("Usage: lsc <gen|gen-check> [--backend=dafny] [--config=path] <file.ts>");
    return 1;
  }
  if ((cmd !== "gen" && cmd !== "gen-check") || backend !== "dafny") {
    console.error(`ERROR: lsc-worker supports only gen|gen-check for --backend=dafny (got: ${cmd} --backend=${backend})`);
    return 1;
  }
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    console.error(`File not found: ${absPath}`);
    return 1;
  }
  const lsc = await loadLsc();
  const sourceText = fs.readFileSync(absPath, "utf8");
  const { options, configFile, configRaw } = effectiveOptionsFresh(lsc, absPath, sourceText, configPath);
  const backendDirective = sourceText.match(/\/\/@ backend (\w+)/);
  if (backendDirective && lscCmdText(backendDirective[1]) !== backend) {
    console.log(`Skipped: ${path.basename(filePath)} (//@ backend ${backendDirective[1]}, current: ${backend})`);
    return 0;
  }
  const dir = path.dirname(absPath);
  const basename = path.basename(filePath);
  const base = path.basename(filePath, ".ts");
  const tsConfigPath = lsc.findUp("tsconfig.json", absPath);
  const single = parseIsolatedSingleFileTsConfig(absPath, tsConfigPath);
  let text: string | undefined;
  if (single) {
    const cacheKey = createHash("sha256")
      .update(basename).update("\0")
      .update(single.raw).update("\0")
      .update(configRaw).update("\0")
      .update(sourceText).digest("hex");
    if (!MAY_HAVE_IMPORT.test(sourceText)) text = getGenCached(cacheKey);
    if (text === undefined) {
      const converted = lsc.tsMorph.ts.convertCompilerOptionsFromJson(single.rawOptions, dir);
      if (converted.errors.length === 0) {
        const project = getSharedProject(lsc, single.optionsKey, converted.options);
        const sourceFile = project.createSourceFile(absPath, sourceText, { overwrite: true });
        try {
          const hasImports = sourceFile.getImportDeclarations().length > 0
            || sourceFile.getExportDeclarations().some((d) => d.hasModuleSpecifier());
          if (!hasImports) {
            text = emitFromSourceFile(lsc, sourceFile, basename, options, configPath);
            if (sourceFile.getReferencedSourceFiles().every((dep) => dep === sourceFile || dep.isDeclarationFile())) {
              putGenCached(cacheKey, text);
            }
          }
        } finally {
          project.removeSourceFile(sourceFile);
        }
      }
    }
  }
  if (text === undefined) {
    const project = tsConfigPath
      ? new lsc.tsMorph.Project({ tsConfigFilePath: tsConfigPath })
      : new lsc.tsMorph.Project({ compilerOptions: { strict: true, target: lsc.tsMorph.ScriptTarget.ESNext, lib: ["lib.esnext.d.ts"] } });
    let sourceFile = project.getSourceFile(absPath);
    if (!sourceFile) {
      sourceFile = project.addSourceFileAtPath(absPath);
      project.resolveSourceFileDependencies();
    }
    text = emitFromSourceFile(lsc, sourceFile, basename, options, configPath);
  }
  const artifactDir = lsc.resolveDafnyArtifactDir(absPath, configFile, options);
  const genPath = path.join(artifactDir, `${base}.dfy.gen`);
  const dfyPath = path.join(artifactDir, `${base}.dfy`);
  guardRelocatedDafnyProof(dir, artifactDir, base, dfyPath);
  fs.mkdirSync(artifactDir, { recursive: true });
  lsc.dafnyGen(genPath, dfyPath, text);
  if (cmd === "gen-check" && !additionsOnlyFast(lsc, genPath, dfyPath, text)) return 1;
  return 0;
}

function forwardIpcStream(name: "stdout" | "stderr", send: (msg: Said) => void) {
  process[name].write = (data: string | Uint8Array, ...args: unknown[]) => {
    send({ stream: name, chunk: typeof data === "string" ? data : Buffer.from(data).toString("utf8") });
    for (const arg of args) if (typeof arg === "function") (arg as () => void)();
    return true;
  };
}

if (import.meta.main) {
  const send = (msg: Said) => { process.send?.(msg); };
  forwardIpcStream("stdout", send);
  forwardIpcStream("stderr", send);
  process.once("disconnect", () => process.exit(0));
  process.on("message", async ({ cwd, args }: Job) => {
    try {
      process.chdir(cwd);
      send({ status: await answer(args) });
    } catch (error) {
      console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
      sharedProjects.clear();
      genCache.clear();
      genCacheBytes = 0;
      send({ status: 1, retire: true });
    }
  });
  send({ ready: true });
}
