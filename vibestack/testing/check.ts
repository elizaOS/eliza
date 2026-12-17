import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type * as TS from "typescript";
import { SUBDIR_VITEST_CONFIG_NAMES, scriptTests } from "./typescript-evidence.ts";
import { loadConfig, workspaceMemberDirs, type ResolvedOwnerConfig } from "../config.ts";
import { InstallationChanged } from "../installed.ts";
import { isKind, isStd, type Spec } from "../parse.ts";
import { escapeRegex, exec, parseCommandString, relativeTo } from "../run.ts";
import { parseCargoRunCommand } from "../targets/shared.ts";
import { cachedFileCitations, citations, companions, discoverCargoWorkspaceMembers, fileCitationSpans, fileDigest, fileDigestIfExists, fileStampText, findCodeBraceBlockEnd, jvmSource, hasCompleteTestReceipt, indent, invalidateCheckInputs, isTestFile, manifest, missingCitations, owner, packageCode, packageManager, packageRunsFormalTools, packageScripts, readCargoPackageName, readFileWithDigest, scanPythonTestDefs, scanRustTestFns, testInputs, tokenize, tsApi, writeWhole, type Citation, type Remember, type Reported } from "../util.ts";
import { pythonImports, pythonTestReach, scanPythonLines } from "./python-evidence.ts";
import type { TestProfile } from "./profile.ts";
import { rustOracleIssues, rustTestReach } from "./rust-evidence.ts";
import { rustCodeLines } from "./rust-lex.ts";

/** The configuration every package shares (vibestack/testing/vitest.ts): `spec init` writes it, and `check` where test/ has nothing to run it. */
export const VITEST_CONFIG = `import { project } from "vibestack/testing/vitest";\n\nexport default project({ root: import.meta.dirname });\n`;

export interface TestsOptions {
  maxWorkers?: number;
  onCitations?: (citations: readonly Citation[]) => void;
  onUncacheable?: () => void;
  runsVitest?: (dir: string) => boolean;
  skipRun?: boolean;
}

// eslint-disable-next-line no-control-regex
export function vitestScriptText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function vitestScriptSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const vitestScriptValueIdFields = new Set(["name", "kind", "type"])
const vitestScriptValueSourceFields = new Set(["script"])
export function vitestScriptValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (vitestScriptValueIdFields.has(field)) return vitestScriptText(value)
    if (vitestScriptValueSourceFields.has(field)) return vitestScriptSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(vitestScriptValue(item, depth + 1, seen, field))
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
      const clean = vitestScriptText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (vitestScriptValueIdFields.has(field) || vitestScriptValueSourceFields.has(field)) ? field : clean
      const cleaned = vitestScriptValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function vitestScriptName(value: unknown): string {
  return typeof value === "string" ? vitestScriptText(value) : ""
}

export function forwardedVitest(root: string, runsVitest: (dir: string) => boolean): string | undefined {
  const scripts = packageScripts(root);
  const name = /^pnpm --filter (@[\w.-]+\/[\w.-]+) test$/.exec(vitestScriptSource(scripts.test ?? ""))?.[1];
  if (!name || scripts.pretest || scripts.posttest || vitestScriptText(packageManager(root).name) !== "pnpm"
    || !fs.existsSync(path.join(root, "pnpm-workspace.yaml")) || vitestScriptText(manifest(root).name ?? "") === name) return undefined;
  const matches = workspaceMemberDirs(root).filter((dir) => vitestScriptText(manifest(path.join(root, dir)).name ?? "") === name);
  if (matches.length !== 1 || !runsVitest(matches[0] + "/")) return undefined;
  const child = path.join(root, matches[0]);
  const manager = packageManager(child);
  if (vitestScriptText(manager.name) !== "pnpm" || !manager.lock || manager.lock !== packageManager(root).lock) return undefined;
  const app = packageScripts(child);
  return vitestScriptSource(app.test ?? "").trim() === "vitest run" && !app.pretest && !app.posttest ? matches[0] : undefined;
}

function resolveTsconfigExtends(fromFile: string, specifier: string): string | undefined {
  if (specifier.includes("${configDir}")) return undefined;
  const pickFile = (candidate: string) => fs.statSync(candidate, { throwIfNoEntry: false })?.isFile() ? candidate : undefined;
  if (specifier.startsWith(".") || path.isAbsolute(specifier)) {
    const base = path.resolve(path.dirname(fromFile), specifier);
    return pickFile(base) ?? pickFile(`${base}.json`) ?? pickFile(path.join(base, "tsconfig.json"));
  }
  const req = createRequire(fromFile);
  for (const candidate of [specifier, `${specifier}.json`, `${specifier}/tsconfig.json`]) {
    try {
      const resolved = req.resolve(candidate);
      if (pickFile(resolved)) return resolved;
    } catch { /* try next form */ }
  }
  return undefined;
}

function tsconfigChain(root: string): [string, string][] {
  let cfg: string | undefined;
  for (let at = path.resolve(root); ; at = path.dirname(at)) {
    const candidate = path.join(at, "tsconfig.json");
    if (fs.existsSync(candidate)) { cfg = candidate; break; }
    if (at === path.dirname(at)) break;
  }
  if (!cfg) return [];
  const fastFiles: string[] = [];
  const visited = new Set<string>();
  const walk = (file: string): boolean => {
    const resolved = path.resolve(file);
    if (visited.has(resolved)) return true;
    visited.add(resolved);
    fastFiles.push(resolved);
    let parsed: unknown;
    try { parsed = JSON.parse(fs.readFileSync(resolved, "utf8")); } catch { return false; }
    if (!parsed || typeof parsed !== "object" || !("extends" in parsed)) return true;
    const rawExtends = (parsed as { extends?: unknown }).extends;
    const list = typeof rawExtends === "string" ? [rawExtends]
      : Array.isArray(rawExtends) && rawExtends.every((item): item is string => typeof item === "string") ? rawExtends
        : undefined;
    if (!list) return false;
    for (const spec of list) {
      const next = resolveTsconfigExtends(resolved, spec);
      if (!next || !walk(next)) return false;
    }
    return true;
  };
  if (walk(cfg)) return fastFiles.map((file) => [file, fileDigestIfExists(file)]);
  const ts = tsApi();
  const seen = new Set<string>([path.resolve(cfg)]);
  ts.getParsedCommandLineOfConfigFile(cfg, {}, {
    ...ts.sys,
    readDirectory: () => [],
    readFile: (file) => { seen.add(path.resolve(file)); return ts.sys.readFile(file); },
    onUnRecoverableConfigFileDiagnostic() {},
  });
  return [...seen].sort().map((file) => [file, fileDigestIfExists(file)]);
}

export const isVitestScript = (script: string) => {
  const plain = vitestScriptSource(script);
  return /^(?:[A-Za-z_]\w*=\S+\s+)*(?:(?:pnpm\s+exec|npx|pnpx)\s+)?(?:(?:[^\s;&|]*\/)?vitest)(?:\s|$)/.test(plain.trim())
  && !/[;&|]/.test(plain)
  && !/(?:^|\s)--max-?[Ww]orkers(?:=|\s|$)/.test(plain);
};

function specBelongsTo(checking: string, dir: string, specDir: string): (file: string) => boolean {
  const areaPattern = new RegExp(`^${escapeRegex(specDir)}/[^/]*/`);
  const owned = new Map<string, boolean>();
  const target = dir.slice(0, -1);
  return (file: string) => {
    const area = file.match(areaPattern)?.[0] ?? "";
    if (!owned.has(area)) owned.set(area, (owner(checking, file) ?? "") === target);
    return owned.get(area)!;
  };
}

function staticAnalysisKey(checking: string, dir: string, root: string, specs: Spec[], codeFiles: readonly string[], scripts: Record<string, string>): string {
  const specDir = loadConfig(checking).spec.dir;
  const hash = createHash("sha256").update(JSON.stringify(["static-tests-v5", dir, specDir, "companions"]));
  let hasDrivers = false;
  for (const file of codeFiles) {
    if (file.startsWith("test/drivers/")) hasDrivers = true;
    hash.update(`${file}\0${fileDigest(path.join(root, file))}\0`);
  }
  if (hasDrivers) {
    for (const [cfgFile, cfgDigest] of tsconfigChain(root)) {
      hash.update(`tsconfig:${cfgFile}\0${cfgDigest}\0`);
    }
    hash.update(`pkg\0${fileDigestIfExists(path.join(root, "package.json"))}\0`);
  }
  const hasSrc = fs.existsSync(path.join(root, "src"));
  hash.update(`src:${hasSrc ? 1 : 0}\0`);
  if (hasSrc) {
    const driverScripts = Object.keys(scripts).filter((k) => k.startsWith("driver:")).sort();
    hash.update(JSON.stringify(driverScripts));
  }
  const belongs = specBelongsTo(checking, dir, specDir);
  const companionDirs = new Set<string>();
  for (const s of specs) {
    const specBelongs = hasSrc && s.stories.length > 0 && !isStd(s.file) && belongs(s.file);
    const others = specBelongs ? companions(checking, s.file) : [];
    for (const other of others) companionDirs.add(other);
    const hasDriverFile = specBelongs && [dir, ...others.map((other) => `${other}/`)].map((at) => fs.existsSync(path.join(checking, at, "test/drivers", `${s.name}.ts`)));
    const hasTraceFile = specBelongs && [dir, ...others.map((other) => `${other}/`)].map((at) => fs.existsSync(path.join(checking, at, "test/traces", `${s.name}.jsonl`)));
    hash.update(JSON.stringify([
      s.file,
      s.name,
      specBelongs,
      others,
      hasDriverFile,
      hasTraceFile,
      s.stories.map((t) => t.title),
      s.rules.map((r) => r.key),
    ]));
  }
  for (const other of [...companionDirs].sort()) {
    const at = path.join(checking, other);
    hash.update(`companion\0${other}\0${fileDigestIfExists(path.join(at, "package.json"))}\0`);
    for (const file of packageCode(at)) if (file.startsWith("test/")) hash.update(`${file}\0${fileDigest(path.join(at, file))}\0`);
  }
  return `static-v4:${hash.digest("hex")}`;
}

/**
 * The tests stage of one of `codeDirs`: the rules its tests are held to, then its own `test` script, run in its
 * directory. A pass is remembered until something the tests read changes, and not at all when it changed while they ran,
 * as a test that writes the code does; in a `check` that Turborepo runs, which
 * waits for the package's `test`, the script has just run and is not run again.
 */
export async function tests(
  checking: string,
  dir: string,
  specs: Spec[],
  remember: Remember,
  mode: TestProfile = "normal",
  fresh = false,
  autoVitest = true,
  options?: TestsOptions,
): Promise<Reported<"tests" | "skipped">[]> {
  const said: Reported<"tests" | "skipped">[] = [];
  const root = path.join(checking, dir);
  try {
    const scripts = packageScripts(root);
    const codeFiles = packageCode(root);
    const specDir = loadConfig(checking).spec.dir;
    const computeStatic = (): { said: Reported<"tests">[]; citations: Citation[] } => {
      const staticSaid: Reported<"tests">[] = [];
      const dirCitations = codeFiles.flatMap((file) => cachedFileCitations(dir + file, path.join(root, file), specDir));
      const dangling = missingCitations(specs, dirCitations);
      if (dangling.length) staticSaid.push([false, "tests", `${dangling.length} citations name no story or rule of the spec`, indent(dangling.join("\n"))]);
      const driverFiles = codeFiles.filter((file) => file.startsWith("test/drivers/"));
      const oracle = driverImportsCached(root, driverFiles).map((problem) => dir + problem);
      if (oracle.length) staticSaid.push([false, "tests", "a driver imports gen/ as types only: it reaches the application, and the spec is the oracle the traces stage compares it with", indent(oracle.join("\n"))]);
      staticSaid.push(...testRules(checking, dir, specs, codeFiles, specDir));
      return { said: staticSaid, citations: dirCitations };
    };
    const staticKey = staticAnalysisKey(checking, dir, root, specs, codeFiles, scripts);
    const staticResult = fresh
      ? computeStatic()
      : await remember(staticKey, () => Promise.resolve(computeStatic()), () => true);
    options?.onCitations?.(staticResult.citations);
    said.push(...staticResult.said);
    // The package's own tests, in whatever runner it chose (AGENTS.md, "Tests"). test/ with nothing to run it gets
    // Vitest, as `spec init` sets it up; the placeholder `npm init` writes is no script.
    let script = /no test specified/.test(scripts.test ?? "") ? undefined : scripts.test;
    if (!script && autoVitest && fs.existsSync(path.join(root, "test"))) {
      said.push([true, "tests", addVitest(root)]);
      script = "vitest run";
    }
    if (!script) return said;
    if (options?.skipRun) {
      said.push([true, "skipped", "tests skipped (--skip-tests): running test suite separately"]);
      return said;
    }
    const forwarded = !dir && options?.runsVitest && forwardedVitest(checking, options.runsVitest);
    if (forwarded) {
      said.push([true, "tests", `forwarded to ${forwarded}, checked with that package`]);
      return said;
    }
    const manager = packageManager(root);
    const fingerprint = testInputs(root, mode);
    if (!fresh && fingerprint !== undefined && hasCompleteTestReceipt(root, mode, fingerprint)) {
      said.push([true, "tests", "pass: the test runner recorded success for these inputs"]);
      return said;
    }
    const runTests = async (): Promise<Reported<"tests">> => {
      const { NODE_TEST_CONTEXT: _, ...env } = process.env;
      const extraArgs: string[] = [];
      if (mode === "nightly") extraArgs.push("--mode", "nightly");
      if (options?.maxWorkers && options.maxWorkers > 0 && isVitestScript(script)) {
        extraArgs.push("--maxWorkers", String(options.maxWorkers));
      }
      const forwardArgs = extraArgs.length && manager.name === "npm" ? ["--", ...extraArgs] : extraArgs;
      const t = await exec(manager.name, ["run", "test", ...forwardArgs], root, { ...env, SPEC_TESTS: fs.realpathSync(checking) });
      invalidateCheckInputs(root);
      const ok = t.status === 0 && !t.stopped;
      // From the runner's list of failures, Vitest's or Node's, at most 200 lines of it; else the end of what it said.
      const stdout = relativeTo(checking, stripVTControlCharacters(t.stdout)), stderr = relativeTo(checking, stripVTControlCharacters(t.stderr));
      const joinOut = (a: string, b: string) => a && b && !a.endsWith("\n") ? `${a}\n${b}` : `${a}${b}`;
      const lines = joinOut(stdout, stderr).split("\n");
      const first = lines.findIndex((l) => /✖ failing tests:|⎯.*Failed (?:Suites|Tests) \d+/.test(l));
      const shown = first < 0 ? joinOut(stdout.split("\n").slice(-80).join("\n"), stderr)
        : [...lines.slice(first, first + 200), ...lines.length > first + 200 ? [`… ${lines.length - first - 200} more lines`] : []].join("\n");
      return [ok, "tests", ok ? "pass" : "fail", indent((shown + (t.stopped ? `\n${t.stopped}` : "")).trim()), `${manager.name} run test`];
    };
    if (fingerprint === undefined) {
      options?.onUncacheable?.();
      said.push(await runTests());
      return said;
    }
    const { withTestsTools } = await import("../cache.ts");
    const runsTools = packageRunsFormalTools(root, "tests");
    said.push(await withTestsTools(runsTools, () => remember(fingerprint, runTests, ([ok]) => {
      if (!ok) return false;
      if (testInputs(root, mode, "tests", { fresh: true }) === fingerprint) return true;
      options?.onUncacheable?.();
      return false;
    })));
  } catch (e) {
    if (e instanceof InstallationChanged) throw e;
    said.push([false, "tests", (e as Error).message]);
  }
  return said;
}

/** Set a package up to run test/ with Vitest, as `spec init` does, and say what was added. */
function addVitest(root: string): string {
  const json = manifest(root);
  writeWhole(path.join(root, "package.json"), JSON.stringify({ ...json, scripts: { ...json.scripts, test: "vitest run" } }, null, 2) + "\n");
  const config = !fs.readdirSync(root).some((f) => /^vitest\.config\.[cm]?[jt]s$/.test(f));
  if (config) writeWhole(path.join(root, "vitest.config.ts"), VITEST_CONFIG);
  return `test/ had nothing to run it: added "test": "vitest run" to package.json${config ? ", and vitest.config.ts" : ""}, as \`spec init\` does`;
}

/** What a module import reaches: generated code, a test library, or anything else (the shell, a service, a helper). */
const reaches = (quoted: string) => {
  const module = quoted.replace(/^["'`]|["'`]$/g, "");
  return /(?:^|\/)gen\//.test(module) ? "gen" : /^(?:vitest|@vitest\/.+|@effect\/vitest|effect(?:\/.+)?|node:test|node:assert(?:\/strict)?|assert|@testing-library\/.+|vibestack\/testing(?:\/.+)?)$/.test(module) ? "library" : "outside";
};

function citationsInSpan(spans: ReturnType<typeof fileCitationSpans>, start: number, end: number): Citation[] {
  const citations: Citation[] = [];
  if (!spans.length || start >= end) return citations;
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].start < start) lo = mid + 1;
    else hi = mid;
  }
  while (lo < spans.length && spans[lo].end <= end) citations.push(spans[lo++].citation);
  return citations;
}

/**
 * The tests of one file, each as its line, whether it reaches only generated code and whether a citation covers it;
 * `generated` when the file imports nothing but gen/ and test libraries. A test is a call of `it` or `test` and what
 * it calls in the same file; it is covered by a citation in it, on the `describe` or layer around it, or in the
 * file's header. Nothing, if the file cannot be read as tokens.
 */
function readTests(text: string, file: string, specDir: string) {
  const tokens = tokenize(text, file);
  if (!tokens) return undefined;
  const word = (i: number) => /^[A-Za-z_$][\w$]*$/.test(tokens[i]?.text ?? "");
  const { blocks, close, statements } = scriptTests(tokens);
  const lineStarts = [0];
  for (let p = text.indexOf("\n"); p !== -1; p = text.indexOf("\n", p + 1)) lineStarts.push(p + 1);
  const lineOf = (pos: number) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const bound = new Map<string, ReturnType<typeof reaches>>();
  const helpers = new Map<string, { from: number; to: number }>();
  let header = text.length;
  for (const s of statements) {
    let i = s.from;
    if (tokens[i].text === "import" && tokens[i + 1]?.text !== "(") {
      if (tokens[i + 1]?.text === "type") continue;
      let fromAt = -1;
      for (let j = i + 1; j <= s.to; j++) if (tokens[j].depth === 0 && tokens[j].text === "from" && /^["']/.test(tokens[j + 1]?.text ?? "")) { fromAt = j; break; }
      const module = tokens[fromAt < 0 ? i + 1 : fromAt + 1]?.text;
      if (!module) continue;
      for (let j = i + 1; j < (fromAt < 0 ? i : fromAt); j++) {
        if (!word(j) || ["type", "as"].includes(tokens[j].text) || tokens[j + 1]?.text === "as") continue;
        const imported = tokens[j - 1]?.text === "as" ? j - 2 : j;
        if (tokens[imported - 1]?.text !== "type") bound.set(tokens[j].text, reaches(module));
      }
      if (fromAt < 0) bound.set(`import ${module}`, reaches(module));
      continue;
    }
    header = Math.min(header, tokens[s.from].pos);
    while (i < tokens.length && ["export", "default", "declare", "async", "effect"].includes(tokens[i].text)) i++;
    if (i >= tokens.length) continue;
    const end = close(i + 1);
    const declares = ["function", "class"].includes(tokens[i].text) ? [tokens[i + 1]?.text === "*" ? i + 2 : i + 1]
      : !["const", "let", "var"].includes(tokens[i].text) ? [] : word(i + 1) ? [i + 1]
      : ["{", "["].includes(tokens[i + 1]?.text) && end > i + 1 ? Array.from({ length: end - i - 2 }, (_, k) => i + 2 + k).filter(word) : [];
    for (const d of declares) if (d < tokens.length) helpers.set(tokens[d].text, s);
  }
  const firstBlockAtOrAfter = (from: number) => {
    let lo = 0;
    let hi = blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (blocks[mid].from < from) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const enclosingStatement = (b: { from: number; to: number }) => {
    if (!statements.length) return undefined;
    let lo = 0;
    let hi = statements.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (statements[mid].from <= b.from) lo = mid;
      else hi = mid - 1;
    }
    const stmt = statements[lo];
    return stmt.from <= b.from && b.to <= stmt.to ? stmt : undefined;
  };
  const innerCache = new Map<object, number>();
  /** Where the code of a statement or test that comes before the first test inside it ends. */
  const inner = (r: { from: number; to: number }) => {
    let end = innerCache.get(r);
    if (end !== undefined) return end;
    end = r.to + 1;
    for (let k = firstBlockAtOrAfter(r.from); k < blocks.length && blocks[k].from <= r.to; k++) {
      const b = blocks[k];
      if (b !== r && b.to <= r.to) {
        end = b.from;
        break;
      }
    }
    innerCache.set(r, end);
    return end;
  };
  const citationSpans = fileCitationSpans(file, text, specDir, { tokens, blocks });
  const spanRange = (from: number, to: number): [number, number] => [tokens[from].pos, to < tokens.length ? tokens[to].pos : text.length];
  const headerCitations = citationsInSpan(citationSpans, 0, header);
  const rangeCitations = new Map<object, Citation[]>();
  const citationsFor = (r: { from: number; to: number }) => {
    let citations = rangeCitations.get(r);
    if (!citations) {
      const [start, end] = spanRange(r.from, inner(r));
      rangeCitations.set(r, citations = citationsInSpan(citationSpans, start, end));
    }
    return citations;
  };
  const dynamicModule = (i: number) => {
    if (!["import", "require"].includes(tokens[i].text) || tokens[i + 1]?.text !== "(" || !/^["'`]/.test(tokens[i + 2]?.text ?? "")) return undefined;
    return reaches(tokens[i + 2].text);
  };
  const collectSpan = (from: number, to: number, named: Set<string>, onHelper: (helper: { from: number; to: number }) => void) => {
    for (let i = from; i < to; i++) {
      if (!word(i) || [".", "?."].includes(tokens[i - 1]?.text) || tokens[i + 1]?.text === ":" && ["{", ","].includes(tokens[i - 1]?.text)) continue;
      const dynamic = dynamicModule(i);
      if (dynamic) named.add(`import(${dynamic})`);
      const name = tokens[i].text;
      named.add(name);
      const helper = helpers.get(name);
      if (helper) onHelper(helper);
    }
  };
  const helperSummary = new Map<object, Set<string>>();
  const summarizeHelper = (h: { from: number; to: number }): Set<string> => {
    const cached = helperSummary.get(h);
    if (cached) return cached;
    const named = new Set<string>();
    const seen = new Set<object>([h]);
    const walk = (from: number, to: number) => collectSpan(from, to, named, (child) => {
      if (seen.has(child)) return;
      seen.add(child);
      const sub = helperSummary.get(child);
      if (sub) for (const item of sub) named.add(item);
      else walk(child.from, child.to + 1);
    });
    walk(h.from, h.to + 1);
    helperSummary.set(h, named);
    return named;
  };
  const imported = [...bound.values()];
  const generated = imported.includes("gen") && !imported.includes("outside") && !tokens.some((_, i) => dynamicModule(i) === "outside");
  const activeBlocks: typeof blocks = [];
  const citations = new Set<Citation>();
  const results = blocks.flatMap((b) => {
    let writeIdx = 0;
    for (let k = 0; k < activeBlocks.length; k++) {
      if (activeBlocks[k].to >= b.from) activeBlocks[writeIdx++] = activeBlocks[k];
    }
    activeBlocks.length = writeIdx;
    const around: { from: number; to: number }[] = [];
    const stmt = enclosingStatement(b);
    if (stmt) around.push(stmt);
    for (const parent of activeBlocks) {
      if (b.to <= parent.to) around.push(parent);
    }
    const inactive = b.skipped || activeBlocks.some((parent) => parent.skipped);
    activeBlocks.push(b);
    if (b.suite) return [];
    // The names the test reaches, through the helpers of the file it calls.
    const named = new Set<string>();
    const seen = new Set<object>();
    const visit = (from: number, to: number) => collectSpan(from, to, named, (helper) => {
      if (seen.has(helper)) return;
      seen.add(helper);
      for (const item of summarizeHelper(helper)) named.add(item);
    });
    visit(b.from, b.to + 1);
    for (const r of around) visit(r.from, inner(r));
    const kinds = [...named].map((n) => n === "import(outside)" ? "outside" : n === "import(gen)" ? "gen" : bound.get(n));
    const generatedOnly = kinds.includes("gen") && !kinds.includes("outside");
    const boundCitations = [...headerCitations, ...citationsFor(b), ...around.flatMap(citationsFor)];
    if (!inactive && !b.empty && !generated && !generatedOnly) for (const citation of boundCitations) citations.add(citation);
    return [{ line: lineOf(tokens[b.from].start), generatedOnly, cited: boundCitations.length > 0, empty: !inactive && b.empty }];
  });
  return { generated, tests: results, citations: [...citations] };
}

type ReadTestsResult = ReturnType<typeof readTests>;
const readTestsCache = new Map<string, { stamp: string; result: ReadTestsResult; lines: number }>();
const driverImportsCache = new Map<string, { stamp: string; problems: string[] }>();

function readTestsCached(absFile: string, relFile: string, specDir: string): { result: ReadTestsResult; lines: number } {
  const st = fileStampText(absFile);
  const key = `${absFile}\0${specDir}`;
  if (st !== undefined) {
    const hit = readTestsCache.get(key);
    if (hit && hit.stamp === st) return hit;
  }
  const { text } = readFileWithDigest(absFile);
  const result = readTests(text, relFile, specDir);
  const lines = text.split("\n").length;
  if (st !== undefined) {
    if (readTestsCache.size >= 2_048) readTestsCache.delete(readTestsCache.keys().next().value!);
    readTestsCache.set(key, { stamp: st, result, lines });
  }
  return { result, lines };
}

export function typeScriptTestCitations(absFile: string, relFile: string, specDir: string): readonly Citation[] {
  return readTestsCached(absFile, relFile, specDir).result?.citations ?? [];
}

function driverImportsCached(root: string, driverFiles: readonly string[]): string[] {
  if (!driverFiles.length) return [];
  const cfgSig = JSON.stringify([tsconfigChain(root), fileDigestIfExists(path.join(root, "package.json"))]);
  const uncached: (readonly [string, string])[] = [];
  const results = new Map<string, string[]>();
  const stamps = new Map<string, string>();
  for (const file of driverFiles) {
    const abs = path.join(root, file);
    const st = fileStampText(abs);
    const key = `${abs}\0${cfgSig}`;
    const hit = st !== undefined ? driverImportsCache.get(key) : undefined;
    if (hit && hit.stamp === st) {
      results.set(file, hit.problems);
    } else {
      if (st !== undefined) stamps.set(file, st);
      uncached.push([file, readFileWithDigest(abs).text]);
    }
  }
  if (uncached.length) {
    const found = driverImports(root, uncached);
    const byFile = new Map<string, string[]>();
    for (const [file] of uncached) byFile.set(file, []);
    for (const item of found) {
      const colon = item.indexOf(":");
      const file = colon >= 0 ? item.slice(0, colon) : "";
      byFile.get(file)?.push(item);
    }
    for (const [file, problems] of byFile) {
      results.set(file, problems);
      const st = stamps.get(file);
      if (st !== undefined) {
        if (driverImportsCache.size >= 1_024) driverImportsCache.delete(driverImportsCache.keys().next().value!);
        driverImportsCache.set(`${path.join(root, file)}\0${cfgSig}`, { stamp: st, problems });
      }
    }
  }
  return driverFiles.flatMap((file) => results.get(file) ?? []);
}

/**
 * The rules a package's tests are held to (AGENTS.md, "Tests"): each reaches past generated code, which the spec
 * proves, and cites what it serves. Beside them, notes: test files to consolidate, and specs of this package that
 * its src/ may shell but that no test or driver checks.
 */
function testRules(checking: string, dir: string, specs: Spec[], codeFiles: readonly string[], specDir: string): Reported<"tests">[] {
  const testFiles = codeFiles.filter((file) => isTestFile(file) && /\.(?:[cm]?[jt]sx?|vibex?)$/.test(file));
  const root = path.join(checking, dir);
  const generatedOnly: string[] = [];
  const uncited: string[] = [];
  const empty: string[] = [];
  const checked = new Set<string>();
  const said: Reported<"tests">[] = [];
  for (const file of testFiles) {
    const { result: read, lines } = readTestsCached(path.join(root, file), file, specDir);
    for (const { spec } of read?.citations ?? []) checked.add(spec);
    if (read?.generated) generatedOnly.push(`${dir}${file}: imports nothing but gen/ and test libraries`);
    for (const t of read?.tests ?? []) {
      if (t.generatedOnly && !read!.generated) generatedOnly.push(`${dir}${file}:${t.line}`);
      if (t.empty) empty.push(`${dir}${file}:${t.line}`);
      if (!t.cited) uncited.push(`${dir}${file}:${t.line}`);
    }
    if (lines >= 15_000) said.push([true, "tests", `note: ${dir}${file} has ${lines} lines; at 15,000, consolidate and simplify it`]);
  }
  if (generatedOnly.length) said.push([false, "tests", `${generatedOnly.length} tests touch only generated code, which the spec proves: route each through src/, or propose deleting it`, indent(generatedOnly.join("\n"))]);
  if (empty.length) said.push([false, "tests", `${empty.length} tests have no body: exercise the cited story through the application and assert the result, then run pnpm check`, indent(empty.join("\n"))]);
  if (uncited.length) said.push([false, "tests", `${uncited.length} tests cite no story or rule: cite the one each serves, fold it into the journey that does, or propose deleting it`, indent(uncited.join("\n"))]);
  // One file per package and runner is the norm: a browser test is another runner, a .vibe test another language.
  const runners = codeFiles.filter((file) => SUBDIR_VITEST_CONFIG_NAMES.includes(path.posix.basename(file)))
    .map((file) => path.posix.dirname(file) + "/").sort((a, b) => b.length - a.length);
  const groups = new Map<string, string[]>();
  for (const f of testFiles) {
    const key = `${runners.find((prefix) => f.startsWith(prefix)) ?? ""} ${/\.browser\.(?:spec|test)\./.test(f)} ${/\.vibex?$/.test(f)}`;
    groups.set(key, [...groups.get(key) ?? [], dir + f]);
  }
  for (const group of groups.values()) if (group.length > 1) said.push([true, "tests", `note: ${group.join(", ")} run in one runner, in one language; one test file each is the norm, so consolidate them`]);
  if (fs.existsSync(path.join(root, "src"))) {
    const belongs = specBelongsTo(checking, dir, specDir);
    // A kind has no story of its own to test: what it asks is checked of its instances at gen.
    const areaPattern = new RegExp(`^${escapeRegex(specDir)}/[^/]*/`);
    // A companion's tests and drivers check its owner's specs as the owner's own do (util.ts, `specCompanionPaths`).
    const byCompanions = new Map<string, Set<string>>();
    const checkedBesides = (file: string) => {
      const area = file.match(areaPattern)?.[0] ?? "";
      if (!byCompanions.has(area)) {
        const others = companions(checking, file).map((other) => `${other}/`);
        byCompanions.set(area, new Set(citations(checking, others).filter((c) => others.some((other) => c.at.startsWith(`${other}test/`))).map((c) => c.spec)));
      }
      return byCompanions.get(area)!;
    };
    const driven = (s: Spec) => [dir, ...companions(checking, s.file).map((other) => `${other}/`)].some((at) => fs.existsSync(path.join(checking, at, "test/drivers", `${s.name}.ts`))
      || fs.existsSync(path.join(checking, at, "test/traces", `${s.name}.jsonl`)) || `driver:${s.name}` in packageScripts(path.join(checking, at)));
    const unchecked = specs.filter((s) => s.stories.length && !isStd(s.file) && !isKind(s) && belongs(s.file) && !checked.has(s.file) && !checkedBesides(s.file).has(s.file)
      && !driven(s));
    if (unchecked.length) said.push([true, "tests", `note: no test or driver checks ${unchecked.map((s) => s.file).join(", ")}; a story that leaves the verified core needs a journey that cites it`]);
  }
  return said;
}

/** Each place a `test/drivers/` module of the package `root` imports or re-exports `gen/` as a value, as `file:line: module`. */
function driverImports(root: string, entries: readonly (readonly [string, string])[]): string[] {
  if (!entries.length) return [];
  const ts = tsApi();
  const config = ts.findConfigFile(root, ts.sys.fileExists);
  const options = { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    ...config ? ts.getParsedCommandLineOfConfigFile(config, {}, { ...ts.sys, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic() {} })?.options : {} };
  const cache = ts.createModuleResolutionCache(root, (file) => file, options);
  return entries.flatMap(([file, text]) => {
    const source = ts.createSourceFile(path.resolve(root, file), text, ts.ScriptTarget.Latest, true);
    let checker: TS.TypeChecker | undefined;
    const getChecker = () => {
      if (!checker) {
        const host = ts.createCompilerHost({ noResolve: true, noLib: true });
        host.getSourceFile = (name) => name === source.fileName ? source : undefined;
        checker = ts.createProgram([source.fileName], { noResolve: true, noLib: true }, host).getTypeChecker();
      }
      return checker;
    };
    const moduleName = (node: TS.Node | undefined, seen = new Set<TS.Symbol>()): string | undefined => {
      if (!node) return undefined;
      if (ts.isStringLiteralLike(node)) return node.text;
      if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) return moduleName(node.expression, seen);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const left = moduleName(node.left, seen), right = moduleName(node.right, seen);
        return left === undefined || right === undefined ? undefined : left + right;
      }
      if (ts.isTemplateExpression(node)) {
        let out = node.head.text;
        for (const span of node.templateSpans) { const value = moduleName(span.expression, seen); if (value === undefined) return undefined; out += value + span.literal.text; }
        return out;
      }
      const symbol = ts.isIdentifier(node) ? getChecker().getSymbolAtLocation(node) : undefined;
      const declaration = symbol?.valueDeclaration;
      if (!symbol || seen.has(symbol) || !declaration || !ts.isVariableDeclaration(declaration) || !(declaration.parent.flags & ts.NodeFlags.Const)) return undefined;
      return moduleName(declaration.initializer, new Set([...seen, symbol]));
    };
    const typesOnly = (node: TS.ImportDeclaration | TS.ExportDeclaration) => ts.isImportDeclaration(node)
      ? !!node.importClause && (node.importClause.isTypeOnly || !node.importClause.name && !!node.importClause.namedBindings
        && ts.isNamedImports(node.importClause.namedBindings) && node.importClause.namedBindings.elements.length > 0 && node.importClause.namedBindings.elements.every((e) => e.isTypeOnly))
      : node.isTypeOnly || !!node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.length > 0 && node.exportClause.elements.every((e) => e.isTypeOnly);
    const found: string[] = [];
    const visit = (node: TS.Node) => {
      const module = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && !typesOnly(node) ? node.moduleSpecifier
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
      const name = moduleName(module);
      const resolved = name && ts.resolveModuleName(name, source.fileName, options, ts.sys, cache, undefined, ts.ModuleKind.ESNext).resolvedModule?.resolvedFileName;
      if (name !== undefined && /(?:^|\/)gen\//.test((resolved ?? name).split(path.sep).join("/")))
        found.push(`${file.split(path.sep).join("/")}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${name}`);
      node.forEachChild(visit);
    };
    visit(source);
    return found;
  });
}

export interface PolyglotTestCheckResult {
  readonly problems: Reported<"tests">[];
  readonly notes: Reported<"tests">[];
  readonly citations: Citation[];
}

interface PolyglotTestFn {
  readonly attrLine?: number;
  readonly inactive?: boolean;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
}

const POLYGLOT_EXT_RE = /\.(?:rs|py|sol|swift|kt)$/;
const POLYGLOT_DRIVER_FILE_RE = /(?:^|\/)(?:tests?\/drivers\/|src\/bin\/driver[^/]*(?:\/main)?\.rs$|driver_[^/]+\.(?:rs|py)$)/;
const SOLIDITY_GEN_BASE_RE = /(?:^|\/)test\/gen\/[^/]*ConformanceBase\.t\.sol$/;

const RUST_STD_AND_TEST_CRATES = new Set([
  "std", "core", "alloc", "proptest", "rstest", "tokio", "serde", "serde_json",
  "pretty_assertions", "tempfile", "assert_matches", "quickcheck",
  "criterion", "futures", "anyhow", "thiserror", "tracing", "rand", "regex", "chrono",
  "uuid", "bytes", "http", "tower", "axum_test", "futures_util", "tokio_tungstenite",
]);

const PYTHON_STD_AND_TEST_MODS = new Set([
  "__future__", "abc", "anyio", "asyncio", "base64", "collections", "contextlib", "copy", "dataclasses",
  "datetime", "decimal", "enum", "fractions", "freezegun", "functools", "hashlib", "hmac",
  "http", "httpx", "hypothesis", "inspect", "io", "itertools", "json", "logging", "math",
  "os", "pathlib", "pydantic", "pytest", "random", "re", "respx", "secrets", "shutil",
  "socket", "sqlite3", "starlette", "struct", "subprocess", "sys", "tempfile", "textual",
  "time", "trio", "typing", "unittest", "urllib", "uuid",
]);

const SWIFT_STD_AND_TEST_MODS = new Set(["XCTest", "Testing", "Foundation", "Combine", "SwiftUI", "UIKit", "Darwin", "Glibc"]);

const readCargoPkgNameFromDir = (dir: string): string | undefined => readCargoPackageName(path.join(dir, "Cargo.toml"));

function stripLineCommentsByExt(lines: readonly string[], ext: string): string[] {
  if (ext === ".java" || ext === ".kt") return jvmSource(lines.join("\n")).code.split("\n");
  if (ext === ".rs") return rustCodeLines(lines.join("\n"));
  if (ext === ".py") return scanPythonLines(lines).code;
  const out: string[] = [];
  let inBlock = false;
  for (const raw of lines) {
    let cur = raw;
    if (inBlock) {
      const end = cur.indexOf("*/");
      if (end < 0) { out.push(""); continue; }
      cur = cur.slice(end + 2);
      inBlock = false;
    }
    cur = cur.replace(/\/\*[\s\S]*?\*\//g, " ");
    const open = cur.indexOf("/*");
    if (open >= 0) {
      cur = cur.slice(0, open);
      inBlock = true;
    }
    const slash = cur.indexOf("//");
    if (slash >= 0) cur = cur.slice(0, slash);
    out.push(cur);
  }
  return out;
}

function parsePolyglotTestFunctions(lines: readonly string[], ext: string, code: readonly string[]): PolyglotTestFn[] {
  const fns: PolyglotTestFn[] = [];
  if (ext === ".rs") {
    for (const span of scanRustTestFns(lines, code)) fns.push({ ...span, line: span.startLine });
    return fns;
  }
  if (ext === ".py") {
    return scanPythonTestDefs(lines, code).map((s) => ({ ...s, line: s.startLine }));
  }
  if (ext === ".sol") {
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^\s*function\s+((?:test|invariant)[A-Za-z0-9_]*)\s*\(/.exec(lines[i]!);
      if (m) fns.push({ name: m[1]!, line: i + 1, endLine: findCodeBraceBlockEnd(lines, i, ext) });
    }
    return fns;
  }
  if (ext === ".kt" || ext === ".java") {
    const pkg = code.map((line) => /^\s*package\s+([\w.]+)/.exec(line)?.[1]).find(Boolean);
    let disabled = false;
    let test = false;
    let owner: { name: string; end: number; disabled: boolean } | undefined;
    for (const [i, raw] of code.entries()) {
      const line = raw.trim();
      if (!line) continue;
      const declaration = line.replace(/^(?:@[\w.]+(?:\([^)]*\))?\s*)+/, (annotations) => {
        test ||= /@(?:[\w.]+\.)?Test\b/.test(annotations);
        disabled ||= /@(?:[\w.]+\.)?(?:Disabled|Ignore)\b/.test(annotations);
        return "";
      });
      if (!declaration) continue;
      const cls = /^(?:(?:public|internal|open|final|abstract)\s+)*class\s+(\w+)/.exec(declaration);
      if (cls && (!owner || i >= owner.end)) {
        owner = { name: pkg ? pkg + "." + cls[1] : cls[1]!, end: findCodeBraceBlockEnd(code, i, ext), disabled };
      } else if (owner && i < owner.end && test) {
        const fn = /^(?:(?:public|internal|override|suspend|final)\s+)*(?:fun|void)\s+([A-Za-z_]\w*|`[^`]+`)\s*\(/.exec(declaration);
        if (fn) {
          const name = fn[1]!.replaceAll("`", "");
          const endLine = /\)\s*=/.test(declaration) ? i + 1 : findCodeBraceBlockEnd(code, i, ext);
          fns.push({ name: owner.name + "." + name, line: i + 1, endLine, inactive: disabled || owner.disabled });
        }
      }
      test = disabled = false;
    }
    return fns;
  }
  if (ext === ".swift") {
    const annotatedRe = /^(?:(?:public|internal|private|override|async)\s+)*func\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
    const unannotatedRe = /^(?:(?:public|internal|private|override|async)\s+)*func\s+(test[A-Za-z0-9_]*)\s*\(/;
    let sawTestAttr = false;
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      if (/^@Test\b/.test(trimmed)) { sawTestAttr = true; continue; }
      const m = sawTestAttr ? annotatedRe.exec(trimmed) : unannotatedRe?.exec(trimmed);
      if (m) {
        fns.push({ name: m[1]!, line: i + 1, endLine: findCodeBraceBlockEnd(lines, i, ext) });
        sawTestAttr = false;
      } else if (trimmed && !trimmed.startsWith("@") && !trimmed.startsWith("//")) {
        sawTestAttr = false;
      }
    }
  }
  return fns;
}

function rustInlineModules(code: readonly string[]) {
  const modules: { start: number; body: number; end: number }[] = [];
  for (let i = 0; i < code.length; i++) {
    if (!/^\s*#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(code[i]!)) continue;
    let j = i;
    while (j < code.length && /^\s*(?:#\s*\[[^\]]*\]\s*)?$/.test(code[j]!)) j++;
    if (j >= code.length || !/^(?:\s*#\s*\[[^\]]*\])*\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*(?:\{|$)/.test(code[j]!)) continue;
    const end = findCodeBraceBlockEnd(code, j, ".rs");
    modules.push({ start: i + 1, body: j + 2, end });
    i = end - 1;
  }
  return modules;
}

function classifyPolyglotImports(
  codeLines: readonly string[],
  ext: string,
  genCrateName: string | undefined,
  appCrateNames: ReadonlySet<string>,
): { hasGen: boolean; hasOutside: boolean } {
  let hasGen = false;
  let hasOutside = false;

  const isGenCrate = (crate: string) =>
    crate === "gen" || crate === genCrateName || crate.endsWith("_gen");

  if (ext === ".rs") {
    const joined = codeLines.join("\n");
    for (const m of joined.matchAll(/\b(?:use|extern\s+crate)\s+(?:::\s*)?([A-Za-z_][A-Za-z0-9_]*)/g)) {
      const crate = m[1]!;
      if (isGenCrate(crate)) hasGen = true;
      else if (appCrateNames.has(crate) || crate === "crate" || crate === "super" || crate === "self") hasOutside = true;
      else if (!RUST_STD_AND_TEST_CRATES.has(crate)) hasOutside = true;
    }
    for (const m of joined.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*::/g)) {
      const crate = m[1]!;
      if (isGenCrate(crate)) hasGen = true;
      else if (appCrateNames.has(crate)) hasOutside = true;
    }
    return { hasGen, hasOutside };
  }

  if (ext === ".py") {
    for (const { module } of pythonImports(codeLines)) {
      const top = module.split(".")[0]!;
      if (top === "gen") hasGen = true;
      else if (!PYTHON_STD_AND_TEST_MODS.has(top)) hasOutside = true;
    }
    return { hasGen, hasOutside };
  }

  if (ext === ".sol") {
    for (const line of codeLines) {
      const m = /^\s*import\s+(?:[^"']*\s+from\s+)?["']([^"']+)["']/.exec(line);
      if (!m) continue;
      const spec = m[1]!;
      if (/(?:^|\/)gen\//.test(spec)) hasGen = true;
      else if (/^(?:forge-std|ds-test|@?openzeppelin|solmate|solady)\//.test(spec)) continue;
      else hasOutside = true;
    }
    return { hasGen, hasOutside };
  }

  if (ext === ".swift") {
    for (const line of codeLines) {
      const m = /^\s*(?:@testable\s+)?import\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
      if (!m) continue;
      const mod = m[1]!;
      if (mod === "Gen" || mod.endsWith("Gen")) hasGen = true;
      else if (!SWIFT_STD_AND_TEST_MODS.has(mod)) hasOutside = true;
    }
    return { hasGen, hasOutside };
  }

  if (ext === ".kt") {
    for (const line of codeLines) {
      const m = /^\s*import\s+([A-Za-z_][A-Za-z0-9_.*]*)/.exec(line);
      if (!m) continue;
      const pkg = m[1]!;
      if (pkg.startsWith("gen.") || pkg.includes(".gen.")) hasGen = true;
      else if (/^(?:org\.junit\.|kotlin\.|kotlinx\.|java\.|javax\.|io\.mockk\.|com\.google\.common\.truth\.)/.test(pkg)) continue;
      else hasOutside = true;
    }
  }
  return { hasGen, hasOutside };
}

function isSkippableLeadingLine(trimmed: string, ext: string): boolean {
  if (!trimmed) return true;
  if ((ext === ".kt" || ext === ".java") && trimmed.startsWith("@")) return /^(?:@[\w.]+(?:\([^)]*\))?\s*)+$/.test(trimmed);
  if (ext === ".py") return trimmed.startsWith("#") || trimmed.startsWith("@");
  if (ext === ".rs") return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || /^#\s*\[[^\]]*\]\s*$/.test(trimmed);
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("@");
}

function readPolyglotSourceLines(ownerRoot: string, file: string): { ext: string; rawLines: string[]; codeLines: string[] } {
  const ext = path.extname(file).toLowerCase();
  const rawLines = readFileWithDigest(path.join(ownerRoot, file)).text.split(/\r?\n/);
  return { ext, rawLines, codeLines: stripLineCommentsByExt(rawLines, ext) };
}

export function configuredPolyglotDrivers(
  ownerRoot: string,
  owner: ResolvedOwnerConfig,
  members: readonly string[] = discoverCargoWorkspaceMembers(ownerRoot),
): ReadonlySet<string> {
  const files = new Set<string>();
  for (const { command, cwd } of Object.values(owner.drivers)) {
    const cargo = parseCargoRunCommand(command);
    if (cargo) {
      const pkg = cargo.buildArgs.findIndex((arg) => arg === "-p" || arg === "--package");
      const name = pkg < 0 ? undefined : cargo.buildArgs[pkg + 1]?.replaceAll("-", "_");
      const scope = path.posix.join(cwd, cargo.manifestPath ? path.posix.dirname(cargo.manifestPath) : ".");
      for (const dir of ["", ...members]) {
        if (scope !== "." && scope !== dir && !dir.startsWith(scope + "/")) continue;
        const crate = readCargoPkgNameFromDir(path.join(ownerRoot, dir));
        if (name && crate !== name) continue;
        if (crate === cargo.binName.replaceAll("-", "_")) files.add(path.posix.join(dir, "src/main.rs"));
        files.add(path.posix.join(dir, "src/bin", cargo.binName + ".rs"));
        files.add(path.posix.join(dir, "src/bin", cargo.binName, "main.rs"));
      }
    } else {
      const parsed = parseCommandString(command);
      if (!parsed) continue;
      const script = [parsed.command, ...parsed.args].find((arg) => arg.endsWith(".py"));
      if (script) files.add(path.posix.join(cwd, script));
      const moduleIndex = parsed.args.indexOf("-m");
      const module = moduleIndex < 0 ? undefined : parsed.args[moduleIndex + 1];
      if (module && /^[\w.]+$/.test(module)) {
        for (const dir of ["", "src"]) files.add(path.posix.join(cwd, dir, module.replaceAll(".", "/") + ".py"));
      }
    }
  }
  for (const file of files) {
    if (file.startsWith("../") || path.isAbsolute(file) || !fs.statSync(path.join(ownerRoot, file), { throwIfNoEntry: false })?.isFile()) files.delete(file);
  }
  return files;
}

function checkPolyglotDriverOracle(
  ownerRoot: string,
  driverFiles: readonly string[],
  genCrateName: string | undefined,
): string[] {
  const problems: string[] = [];

  for (const file of driverFiles) {
    const { ext, codeLines } = readPolyglotSourceLines(ownerRoot, file);

    if (ext === ".rs") {
      for (const issue of rustOracleIssues(codeLines, genCrateName)) problems.push(file + ":" + issue);
    } else if (ext === ".py") {
      for (const { line, module } of pythonImports(codeLines)) {
        if (!/^gen(?:\.|$)/.test(module) || /^gen\.\w*_conformance$/.test(module)) continue;
        problems.push(`${file}:${line}: imports oracle module ${module}. Import the runner from gen._conformance and drive the application through src/.`);
      }
    } else if (ext === ".sol") {
      for (let i = 0; i < codeLines.length; i += 1) {
        const line = codeLines[i]!;
        const m = /^\s*import\s+(?:[^"']*\s+from\s+)?["']([^"']+)["']/.exec(line);
        if (m && /(?:^|\/)gen\//.test(m[1]!) && !/(?:^|\/)I[A-Z]\w*\.sol$|ConformanceBase\.t\.sol$/.test(m[1]!)) {
          problems.push(`${file}:${i + 1}: imports oracle ${m[1]}`);
        }
      }
    } else if (ext === ".swift" || ext === ".kt") {
      for (let i = 0; i < codeLines.length; i += 1) {
        const line = codeLines[i]!;
        if (/\bgen\b.*\b(?:step|enabled|inv|initial)\b/.test(line)) {
          problems.push(`${file}:${i + 1}: references gen oracle directly`);
        }
      }
    }
  }
  return problems;
}

function collectCargoWorkspaceMembers(root: string, ownerRoot: string, dirPrefix: string): string[] {
  const normRel = (rel: string) => rel.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const declaredOwners = new Set<string>();
  try {
    for (const ownerDir of Object.values(loadConfig(root).spec.owners)) {
      const norm = normRel(ownerDir);
      if (norm) declaredOwners.add(norm);
    }
  } catch { /* ignore invalid config */ }
  return discoverCargoWorkspaceMembers(ownerRoot, { excludeDirs: declaredOwners, dirPrefix, skipWithSpec: true });
}

const polyglotTestCheckCache = new Map<string, { sig: string; result: PolyglotTestCheckResult }>();

function polyglotCacheSig(
  ownerRoot: string,
  specDir: string,
  codeFiles: readonly string[],
  specs: readonly Spec[],
  ownerCfg: ResolvedOwnerConfig,
  workspaceMembers: readonly string[],
): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(["polyglot-static-v4", specDir, ownerCfg.lang, ownerCfg.drivers, workspaceMembers]));
  for (const file of codeFiles) {
    const abs = path.join(ownerRoot, file);
    hash.update(`${file}\0${fileStampText(abs) ?? fileDigest(abs)}\0`);
  }
  for (const dir of ["gen", "", ...workspaceMembers]) {
    const manifest = path.join(ownerRoot, dir, "Cargo.toml");
    hash.update(dir + "\0" + (fileStampText(manifest) ?? fileDigestIfExists(manifest)) + "\0");
  }
  for (const s of specs) {
    hash.update(JSON.stringify([
      s.file,
      s.name,
      s.stories.map((t) => t.title),
      s.rules.map((r) => r.key),
      fs.existsSync(path.join(ownerRoot, "test/drivers", `${s.name}.ts`)),
      fs.existsSync(path.join(ownerRoot, "test/traces", `${s.name}.jsonl`)),
    ]));
  }
  return hash.digest("hex");
}

function analyzeTestCitations(
  lines: readonly string[],
  code: readonly string[],
  ext: string,
  inline: boolean,
  citeLines: readonly number[],
  genCrateName: string | undefined,
  appCrateNames: ReadonlySet<string>,
) {
  const fns = parsePolyglotTestFunctions(lines, ext, code);
  const modules = inline ? rustInlineModules(code) : [];
  const { hasGen, hasOutside } = classifyPolyglotImports(code, ext, genCrateName, appCrateNames);
  const fileGenerated = hasGen && !hasOutside && !inline;
  const isGenerated = !hasGen || fileGenerated ? undefined
    : ext === ".py" ? pythonTestReach(code, PYTHON_STD_AND_TEST_MODS)
    : ext === ".rs" ? rustTestReach(code, genCrateName, appCrateNames, RUST_STD_AND_TEST_CRATES, modules)
    : undefined;
  const generated: number[] = [];
  const active = new Set<number>();
  const byCitation = new Map<number, string[]>();
  const all = new Set<number>();
  const uncited: number[] = [];
  const inactive: number[] = [];
  const leading = (line: number) => {
    while (line > 1 && isSkippableLeadingLine(lines[line - 2]!.trim(), ext)) line--;
    return line;
  };
  const headerEnd = (at: number) => {
    while (at <= lines.length && isSkippableLeadingLine(lines[at - 1]!.trim(), ext)) at++;
    return at;
  };
  const fileHeader = !inline && fns.length ? Math.min(headerEnd(1), leading(fns[0]!.attrLine ?? fns[0]!.line)) : 1;
  for (const mod of modules) {
    const start = leading(mod.start);
    for (const ln of citeLines) if (ln >= start && ln <= mod.end) all.add(ln);
  }
  for (const fn of fns) {
    const start = leading(fn.attrLine ?? fn.line);
    const mod = modules.find((m) => m.body <= fn.line && m.end >= fn.line);
    const first = mod && fns.find((f) => f.line >= mod.body);
    const modHead = first && mod ? Math.min(headerEnd(mod.body), leading(first.attrLine ?? first.line)) : 0;
    const modStart = mod ? leading(mod.start) : 0;
    const bound = citeLines.filter((ln) => ln < fileHeader || (ln >= modStart && ln < modHead) || (ln >= start && ln <= fn.endLine));
    for (const ln of bound) all.add(ln);
    if (fn.inactive) {
      inactive.push(fn.line);
      continue;
    }
    if (!bound.length) uncited.push(fn.line);
    if (fileGenerated) continue;
    if (isGenerated?.(fn.line, fn.endLine)) {
      generated.push(fn.line);
      continue;
    }
    for (const ln of bound) {
      active.add(ln);
      const list = byCitation.get(ln);
      if (list) list.push(fn.name);
      else byCitation.set(ln, [fn.name]);
    }
  }
  return { fns, active, all, byCitation, uncited, inactive, fileGenerated, generated };
}

function polyglotBindings(absFile: string, relFile: string, specDir: string) {
  const citeLines = cachedFileCitations(relFile, absFile, specDir).map((row) => Number(row.at.slice(row.at.lastIndexOf(":") + 1)));
  const { ext, rawLines, codeLines } = readPolyglotSourceLines(path.dirname(absFile), path.basename(absFile));
  let generated: string | undefined;
  const appCrates = new Set<string>();
  if (ext === ".rs") {
    for (let dir = path.dirname(absFile); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      const name = readCargoPkgNameFromDir(dir);
      if (name) appCrates.add(name);
      generated ??= readCargoPkgNameFromDir(path.join(dir, "gen"));
      if (fs.existsSync(path.join(dir, specDir)) || fs.existsSync(path.join(dir, ".git"))) break;
    }
  }
  return analyzeTestCitations(rawLines, codeLines, ext, ext === ".rs" && !isPolyglotTestFile(relFile), citeLines, generated, appCrates);
}

export function polyglotTestNames(absFile: string, specDir: string): ReadonlyMap<number, readonly string[]> {
  return polyglotBindings(absFile, absFile, specDir).byCitation;
}

export function polyglotTestCitationLines(absFile: string, relFile: string, specDir: string): ReadonlySet<number> {
  if (POLYGLOT_DRIVER_FILE_RE.test(relFile)) return new Set();
  return polyglotBindings(absFile, relFile, specDir).active;
}

export function rustInlineCitationLines(absFile: string, relFile: string, specDir: string): ReadonlySet<number> {
  return polyglotBindings(absFile, relFile, specDir).all;
}

function isPolyglotTestFile(file: string): boolean {
  if (!POLYGLOT_EXT_RE.test(file)) return false;
  if (POLYGLOT_DRIVER_FILE_RE.test(file) || SOLIDITY_GEN_BASE_RE.test(file)) return false;
  return isTestFile(file) || /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/.test(file) || /^tests?\/.*\.t\.sol$/.test(file) || /_test\.rs$/.test(file);
}

/**
 * Enforce all Vibestack static test rules across polyglot owners (`.rs`, `.py`, `.sol`, `.swift`, `.kt`):
 * dangling citations, test-function citations, reach-past-`gen/`, driver oracle isolation, and unchecked-story notes.
 */
export function checkPolyglotTestFiles(
  root: string,
  dir: string,
  specs: readonly Spec[],
  ownerCfg: ResolvedOwnerConfig,
): PolyglotTestCheckResult {
  const dirPrefix = !dir || dir === "." ? "" : dir.endsWith("/") ? dir : `${dir}/`;
  const ownerRoot = dirPrefix ? path.join(root, dirPrefix) : root;
  const problems: Reported<"tests">[] = [];
  const notes: Reported<"tests">[] = [];
  if (!fs.existsSync(ownerRoot)) return { problems, notes, citations: [] };

  const specDir = loadConfig(root).spec.dir;
  const workspaceMembers = collectCargoWorkspaceMembers(root, ownerRoot, dirPrefix);
  const codeFileSet = new Set(packageCode(ownerRoot));
  for (const memberRel of workspaceMembers) {
    for (const file of packageCode(path.join(ownerRoot, memberRel))) {
      codeFileSet.add(`${memberRel}/${file}`);
    }
  }
  const codeFiles = [...codeFileSet]
    .sort()
    .filter((file) => !/(?:^|\/)venv\//.test(file) && !(ownerCfg.lang === "solidity" && /(?:^|\/)lib\//.test(file)));
  const cacheKey = `${path.resolve(ownerRoot)}\0${dirPrefix}\0${specDir}`;
  const sig = polyglotCacheSig(ownerRoot, specDir, codeFiles, specs, ownerCfg, workspaceMembers);
  const cached = polyglotTestCheckCache.get(cacheKey);
  if (cached && cached.sig === sig) return cached.result;
  const dirCitations = codeFiles.flatMap((file) => cachedFileCitations(dirPrefix + file, path.join(ownerRoot, file), specDir));

  const dangling = missingCitations([...specs], dirCitations);
  if (dangling.length) {
    problems.push([false, "tests", `${dangling.length} citations name no story or rule of the spec`, indent(dangling.join("\n"))]);
  }

  const genCrateName = readCargoPkgNameFromDir(path.join(ownerRoot, "gen"));
  const appCrateNames = new Set<string>();
  const rootAppCrate = readCargoPkgNameFromDir(ownerRoot);
  if (rootAppCrate) appCrateNames.add(rootAppCrate);
  for (const memberRel of workspaceMembers) {
    const memberCrate = readCargoPkgNameFromDir(path.join(ownerRoot, memberRel));
    if (memberCrate) appCrateNames.add(memberCrate);
  }

  const configured = configuredPolyglotDrivers(ownerRoot, ownerCfg, workspaceMembers);
  const driverFiles = codeFiles.filter((file) => POLYGLOT_DRIVER_FILE_RE.test(file) || configured.has(file));
  const tsDrivers = driverFiles.filter((file) => /\.(?:[cm]?[jt]sx?|vibex?)$/.test(file));
  const polyDrivers = driverFiles.filter((file) => POLYGLOT_EXT_RE.test(file));
  const oracleIssues = [
    ...driverImportsCached(ownerRoot, tsDrivers).map((p) => dirPrefix + p),
    ...checkPolyglotDriverOracle(ownerRoot, polyDrivers, genCrateName).map((p) => dirPrefix + p),
  ];
  if (oracleIssues.length) {
    problems.push([
      false,
      "tests",
      "a driver imports gen/ oracle logic directly: it must drive src/ and may only import _conformance from gen/",
      indent(oracleIssues.join("\n")),
    ]);
  }

  const citationLinesByFile = new Map<string, number[]>();
  for (const row of dirCitations) {
    const colon = row.at.lastIndexOf(":");
    if (colon <= 0) continue;
    const f = row.at.slice(0, colon);
    const lineNum = Number.parseInt(row.at.slice(colon + 1), 10);
    if (!Number.isFinite(lineNum)) continue;
    const list = citationLinesByFile.get(f) ?? [];
    list.push(lineNum);
    citationLinesByFile.set(f, list);
  }

  const generatedOnly: string[] = [];
  const uncited: string[] = [];
  const inactive: string[] = [];
  const checkedLines = new Set<string>();

  for (const file of codeFiles) {
    const inline = !isPolyglotTestFile(file);
    if (inline && (!file.endsWith(".rs") || POLYGLOT_DRIVER_FILE_RE.test(file))) continue;
    const { ext, rawLines, codeLines } = readPolyglotSourceLines(ownerRoot, file);
    if (inline && !rawLines.some((line) => line.includes("test"))) continue;
    const label = dirPrefix + file;
    const citeLines = citationLinesByFile.get(label) ?? [];
    const result = analyzeTestCitations(rawLines, codeLines, ext, inline, citeLines, genCrateName, appCrateNames);
    if (inline && !result.fns.length) continue;
    if (result.fileGenerated) generatedOnly.push(label + ": imports nothing but gen/ and test libraries");
    for (const line of result.generated) generatedOnly.push(label + ":" + line);
    if (!result.fns.length && !citeLines.length) uncited.push(label + ":1");
    for (const line of result.uncited) uncited.push(label + ":" + line);
    for (const line of result.inactive) inactive.push(label + ":" + line);
    for (const line of result.active) checkedLines.add(label + ":" + line);
  }

  if (inactive.length) {
    problems.push([false, "tests", inactive.length + " skipped or empty tests cannot cover a story. Exercise the real application and assert its result, then rerun check.", indent(inactive.join("\n"))]);
  }
  if (generatedOnly.length) {
    problems.push([
      false,
      "tests",
      `${generatedOnly.length} tests touch only generated code, which the spec proves: route each through src/, or propose deleting it`,
      indent(generatedOnly.join("\n")),
    ]);
  }
  if (uncited.length) {
    problems.push([
      false,
      "tests",
      `${uncited.length} tests cite no story or rule: cite the one each serves, fold it into the journey that does, or propose deleting it`,
      indent(uncited.join("\n")),
    ]);
  }

  const hasImplDir = ["src", "Sources", "app/src/main"].some((d) => fs.existsSync(path.join(ownerRoot, d)))
    || codeFiles.some((f) => !isPolyglotTestFile(f) && !POLYGLOT_DRIVER_FILE_RE.test(f));
  if (hasImplDir) {
    const checked = new Set(dirCitations.filter((c) => checkedLines.has(c.at)).map((c) => c.spec));
    const belongs = specBelongsTo(root, dirPrefix, specDir);
    const unchecked = specs.filter((s) =>
      s.stories.length > 0
      && !isStd(s.file)
      && !isKind(s)
      && belongs(s.file)
      && !checked.has(s.file)
      && !(s.name in ownerCfg.drivers)
      && !fs.existsSync(path.join(ownerRoot, "test/drivers", `${s.name}.ts`))
      && !fs.existsSync(path.join(ownerRoot, "test/traces", `${s.name}.jsonl`)));
    if (unchecked.length) {
      notes.push([
        true,
        "tests",
        `note: no test or driver checks ${unchecked.map((s) => s.file).join(", ")}; a story that leaves the verified core needs a journey that cites it`,
      ]);
    }
  }

  const result: PolyglotTestCheckResult = { problems, notes, citations: dirCitations };
  if (polyglotTestCheckCache.size >= 512) polyglotTestCheckCache.delete(polyglotTestCheckCache.keys().next().value!);
  polyglotTestCheckCache.set(cacheKey, { sig, result });
  return result;
}
