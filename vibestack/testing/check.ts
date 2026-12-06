import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type * as TS from "typescript";
import { withTestsTools } from "../cache.ts";
import { loadConfig, type ResolvedOwnerConfig } from "../config.ts";
import { InstallationChanged } from "../installed.ts";
import { heading, isKind, isStd, type Spec } from "../parse.ts";
import { escapeRegex, exec, relativeTo } from "../run.ts";
import { cachedFileCitations, citations, companions, fileDigest, fileDigestIfExists, fileStampText, hasCompleteTestReceipt, indent, invalidateCheckInputs, isTestFile, manifest, missingCitations, owner, packageCode, packageManager, packageRunsFormalTools, packageScripts, readCargoPackageName, readFileWithDigest, scanPythonTestDefs, testInputs, tokenize, tsApi, writeWhole, type Citation, type Remember, type Reported } from "../util.ts";
import type { TestProfile } from "./profile.ts";

/** The configuration every package shares (vibestack/testing/vitest.ts): `spec init` writes it, and `check` where test/ has nothing to run it. */
export const VITEST_CONFIG = `import { project } from "vibestack/testing/vitest";\n\nexport default project({ root: import.meta.dirname });\n`;

export interface TestsOptions {
  maxWorkers?: number;
  onCitations?: (citations: readonly Citation[]) => void;
  skipRun?: boolean;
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

const isVitestScript = (script: string) =>
  /^(?:[A-Za-z_]\w*=\S+\s+)*(?:(?:pnpm\s+exec|npx|pnpx)\s+)?(?:(?:[^\s;&|]*\/)?vitest)(?:\s|$)/.test(script.trim())
  && !/[;&|]/.test(script)
  && !/(?:^|\s)--max-?[Ww]orkers(?:=|\s|$)/.test(script);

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
  const hash = createHash("sha256").update(JSON.stringify(["static-tests-v1", dir, specDir, "companions"]));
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
      s.rules.map((r) => heading(r)),
    ]));
  }
  for (const other of [...companionDirs].sort()) {
    const at = path.join(checking, other);
    hash.update(`companion\0${other}\0${fileDigestIfExists(path.join(at, "package.json"))}\0`);
    for (const file of packageCode(at)) if (file.startsWith("test/")) hash.update(`${file}\0${fileDigest(path.join(at, file))}\0`);
  }
  return `static-v1:${hash.digest("hex")}`;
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
      const testFiles = codeFiles.filter((file) => isTestFile(file));
      staticSaid.push(...testRules(checking, dir, specs, testFiles, dirCitations, specDir));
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
    const runsTools = packageRunsFormalTools(root, "tests");
    said.push(await (fingerprint === undefined ? runTests()
      : withTestsTools(runsTools, () => remember(fingerprint, runTests, ([ok]) => ok && testInputs(root, mode, "tests", { fresh: true }) === fingerprint))));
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

/**
 * The tests of one file, each as its line, whether it reaches only generated code and whether a citation covers it;
 * `generated` when the file imports nothing but gen/ and test libraries. A test is a call of `it` or `test` and what
 * it calls in the same file; it is covered by a citation in it, on the `describe` or layer around it, or in the
 * file's header. Nothing, if the file cannot be read as tokens.
 */
const QUOTED_HEADING = '(?:[^"]|"(?=[^\\s"\';),`])[^"]*")+';
const citationSpanRegexes = new Map<string, RegExp>();
function citationSpansIn(text: string, specDir: string): [start: number, end: number][] {
  if (!text.includes(`${specDir}/`)) return [];
  let pattern = citationSpanRegexes.get(specDir);
  if (!pattern) {
    pattern = new RegExp(`(?<![\\w/.-])(${escapeRegex(specDir)}\\/(?:[A-Za-z0-9]+\\/)*[A-Za-z0-9]+\\.md), "(${QUOTED_HEADING})"`, "g");
    citationSpanRegexes.set(specDir, pattern);
  }
  const spans: [number, number][] = [];
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index !== undefined) spans.push([match.index, match.index + match[0].length]);
  }
  return spans;
}

function hasCitationInSpan(spans: readonly [number, number][], start: number, end: number): boolean {
  if (!spans.length || start >= end) return false;
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid][0] < start) lo = mid + 1;
    else hi = mid;
  }
  return lo < spans.length && spans[lo][1] <= end;
}

function readTests(text: string, file?: string, specDir = "spec"): { generated: boolean; tests: { line: number; generatedOnly: boolean; cited: boolean }[] } | undefined {
  const tokens = tokenize(text, file);
  if (!tokens) return undefined;
  const word = (i: number) => /^[A-Za-z_$][\w$]*$/.test(tokens[i]?.text ?? "");
  const closing = new Int32Array(tokens.length).fill(-1);
  const openAt: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    while (openAt.length && tokens[openAt.at(-1)!].depth >= tokens[i].depth) closing[openAt.pop()!] = i;
    openAt.push(i);
  }
  const close = (i: number) => closing[i];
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
  // Top-level statements: a word that starts a line outside every bracket, unless the line before ends in an operator.
  const starts = tokens.flatMap((t, i) => t.depth === 0 && (i === 0 || t.fresh && word(i) && !/[=,.:?+\-*/%&|^<>!~]$/.test(tokens[i - 1].text)) ? [i] : []);
  const statements = starts.map((from, n) => ({ from, to: (starts[n + 1] ?? tokens.length) - 1 }));
  const bound = new Map<string, ReturnType<typeof reaches>>();
  const runners = new Set(["it", "test"]);
  const runnerNamespaces = new Set<string>();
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
      if (/^["'](?:vitest|@effect\/vitest|node:test)["']$/.test(module)) {
        if (tokens[i + 1]?.text === "*" && tokens[i + 2]?.text === "as" && tokens[i + 3]) runnerNamespaces.add(tokens[i + 3].text);
        else if (word(i + 1)) runners.add(tokens[i + 1].text);
        for (let j = i + 1; j < fromAt; j++) if (["it", "test"].includes(tokens[j].text) && tokens[j - 1]?.text !== "type") {
          const local = tokens[j + 1]?.text === "as" ? tokens[j + 2]?.text : tokens[j].text;
          if (local) runners.add(local);
        }
      }
      for (let j = i + 1; j < (fromAt < 0 ? i : fromAt); j++)
        if (word(j) && !["type", "as"].includes(tokens[j].text) && tokens[j - 1]?.text !== "type" && tokens[j + 1]?.text !== "as") bound.set(tokens[j].text, reaches(module));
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
  const blocks: { from: number; to: number }[] = [];
  tokens.forEach((t, i) => {
    let j = i + 1;
    if ([".", "function"].includes(tokens[i - 1]?.text)) return;
    if (runnerNamespaces.has(t.text) && tokens[j]?.text === "." && ["it", "test"].includes(tokens[j + 1]?.text)) j += 2;
    else if (runnerNamespaces.has(t.text) && tokens[j]?.text === "[" && /^["'](?:it|test)["']$/.test(tokens[j + 1]?.text ?? "") && tokens[j + 2]?.text === "]") j += 3;
    else if (!runners.has(t.text)) return;
    while (tokens[j]?.text === "." && word(j + 1)) j += 2;
    if (tokens[j]?.text !== "(") return;
    let to = close(j);
    if (to < 0) return;
    while (tokens[to + 1]?.text === "(") {
      const next = close(to + 1);
      if (next < 0) break;
      to = next;
    }
    blocks.push({ from: i, to });
  });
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
  const citationSpans = citationSpansIn(text, specDir);
  const spanRange = (from: number, to: number): [number, number] => [tokens[from].pos, to < tokens.length ? tokens[to].pos : text.length];
  const headerCited = hasCitationInSpan(citationSpans, 0, header);
  const rangeCited = new Map<object, boolean>();
  const isRangeCited = (r: { from: number; to: number }) => {
    let hit = rangeCited.get(r);
    if (hit === undefined) {
      const [start, end] = spanRange(r.from, inner(r));
      rangeCited.set(r, hit = hasCitationInSpan(citationSpans, start, end));
    }
    return hit;
  };
  const outsideNamed = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      if (tokens[i].text === "import" && tokens[i + 1]?.text === "(" && reaches(tokens[i + 2]?.text ?? "") === "outside") return true;
    }
    return false;
  };
  const collectSpan = (from: number, to: number, named: Set<string>, onHelper: (helper: { from: number; to: number }) => void) => {
    if (outsideNamed(from, to)) named.add("import()");
    for (let i = from; i < to; i++) {
      if (!word(i)) continue;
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
  const activeBlocks: { from: number; to: number }[] = [];
  const results = blocks.map((b) => {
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
    activeBlocks.push(b);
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
    const kinds = [...named].map((n) => n === "import()" ? "outside" : bound.get(n));
    const [bStart, bEnd] = spanRange(b.from, b.to + 1);
    return {
      line: lineOf(tokens[b.from].start),
      generatedOnly: kinds.includes("gen") && !kinds.includes("outside"),
      cited: headerCited || hasCitationInSpan(citationSpans, bStart, bEnd) || around.some(isRangeCited),
    };
  });
  return {
    generated: imported.includes("gen") && !imported.includes("outside") && !outsideNamed(0, tokens.length),
    tests: results,
  };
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
function testRules(checking: string, dir: string, specs: Spec[], testFiles: readonly string[], dirCitations: readonly Citation[], specDir: string): Reported<"tests">[] {
  const root = path.join(checking, dir);
  const generatedOnly: string[] = [];
  const uncited: string[] = [];
  const said: Reported<"tests">[] = [];
  for (const file of testFiles) {
    const { result: read, lines } = readTestsCached(path.join(root, file), file, specDir);
    if (read?.generated) generatedOnly.push(`${dir}${file}: imports nothing but gen/ and test libraries`);
    for (const t of read?.tests ?? []) {
      if (t.generatedOnly && !read!.generated) generatedOnly.push(`${dir}${file}:${t.line}`);
      if (!t.cited) uncited.push(`${dir}${file}:${t.line}`);
    }
    if (lines >= 15_000) said.push([true, "tests", `note: ${dir}${file} has ${lines} lines; at 15,000, consolidate and simplify it`]);
  }
  if (generatedOnly.length) said.push([false, "tests", `${generatedOnly.length} tests touch only generated code, which the spec proves: route each through src/, or propose deleting it`, indent(generatedOnly.join("\n"))]);
  if (uncited.length) said.push([false, "tests", `${uncited.length} tests cite no story or rule: cite the one each serves, fold it into the journey that does, or propose deleting it`, indent(uncited.join("\n"))]);
  // One file per package and runner is the norm: a browser test is another runner, a .vibe test another language.
  const groups = new Map<string, string[]>();
  for (const f of testFiles) {
    const key = `${/\.browser\.test\./.test(f)} ${/\.vibex?$/.test(f)}`;
    groups.set(key, [...groups.get(key) ?? [], dir + f]);
  }
  for (const group of groups.values()) if (group.length > 1) said.push([true, "tests", `note: ${group.join(", ")} run in one runner, in one language; one test file each is the norm, so consolidate them`]);
  if (fs.existsSync(path.join(root, "src"))) {
    const checked = new Set(dirCitations.filter((c) => c.at.startsWith(`${dir}test/`)).map((c) => c.spec));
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
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
}

const POLYGLOT_EXT_RE = /\.(?:rs|py|sol|swift|kt)$/;
const POLYGLOT_DRIVER_FILE_RE = /^(?:tests?\/drivers\/|src\/bin\/driver[^/]*\.rs$|(?:.*\/)?driver_[^/]+\.rs$)/;
const SOLIDITY_GEN_BASE_RE = /(?:^|\/)test\/gen\/[^/]*ConformanceBase\.t\.sol$/;

const RUST_STD_AND_TEST_CRATES = new Set([
  "std", "core", "alloc", "proptest", "rstest", "tokio", "serde", "serde_json",
  "pretty_assertions", "insta", "tempfile", "assert_matches", "mockall", "quickcheck",
  "criterion", "futures", "anyhow", "thiserror", "tracing", "rand", "regex", "chrono",
  "uuid", "bytes", "http", "tower", "axum_test",
]);

const PYTHON_STD_AND_TEST_MODS = new Set([
  "abc", "anyio", "asyncio", "base64", "collections", "contextlib", "copy", "dataclasses",
  "datetime", "decimal", "enum", "fractions", "freezegun", "functools", "hashlib", "hmac",
  "http", "httpx", "hypothesis", "inspect", "io", "itertools", "json", "logging", "math",
  "os", "pathlib", "pydantic", "pytest", "random", "re", "respx", "secrets", "shutil",
  "socket", "sqlite3", "starlette", "struct", "subprocess", "sys", "tempfile", "textual",
  "time", "trio", "typing", "unittest", "urllib", "uuid",
]);

const SWIFT_STD_AND_TEST_MODS = new Set(["XCTest", "Testing", "Foundation", "Combine", "SwiftUI", "UIKit", "Darwin", "Glibc"]);

const readCargoPkgNameFromDir = (dir: string): string | undefined => readCargoPackageName(path.join(dir, "Cargo.toml"));

function stripLineCommentsByExt(lines: readonly string[], ext: string): string[] {
  if (ext === ".py") return lines.map((l) => l.replace(/#.*$/, ""));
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

function findBraceBlockEnd(lines: readonly string[], startIdx: number): number {
  let depth = 0;
  let opened = false;
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i]!;
    for (let k = 0; k < line.length; k += 1) {
      if (line[k] === "{") { depth += 1; opened = true; }
      else if (line[k] === "}") {
        depth -= 1;
        if (opened && depth <= 0) return i + 1;
      }
    }
  }
  return lines.length;
}

function parsePolyglotTestFunctions(lines: readonly string[], ext: string): PolyglotTestFn[] {
  const fns: PolyglotTestFn[] = [];
  if (ext === ".rs") {
    let sawTestAttr = false;
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      if (/^#\[(?:\s*[A-Za-z0-9_]+::)*(?:test|rstest|proptest)\b/.test(trimmed)) {
        sawTestAttr = true;
        continue;
      }
      if (sawTestAttr) {
        const m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
        if (m) {
          fns.push({ name: m[1]!, line: i + 1, endLine: findBraceBlockEnd(lines, i) });
          sawTestAttr = false;
          continue;
        }
        if (trimmed && !trimmed.startsWith("#[") && !trimmed.startsWith("//") && !trimmed.startsWith("/*")) {
          sawTestAttr = false;
        }
      }
    }
    return fns;
  }
  if (ext === ".py") {
    return scanPythonTestDefs(lines).map((s) => ({ name: s.name, line: s.startLine, endLine: s.endLine }));
  }
  if (ext === ".sol") {
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^\s*function\s+((?:test|invariant)[A-Za-z0-9_]*)\s*\(/.exec(lines[i]!);
      if (m) fns.push({ name: m[1]!, line: i + 1, endLine: findBraceBlockEnd(lines, i) });
    }
    return fns;
  }
  if (ext === ".swift" || ext === ".kt") {
    const annotatedRe = ext === ".swift"
      ? /^(?:(?:public|internal|private|override|async)\s+)*func\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/
      : /^(?:(?:public|internal|override|suspend)\s+)*fun\s+([A-Za-z_][A-Za-z0-9_]*|`[^`]+`)\s*\(/;
    const unannotatedRe = ext === ".swift"
      ? /^(?:(?:public|internal|private|override|async)\s+)*func\s+(test[A-Za-z0-9_]*)\s*\(/
      : undefined;
    let sawTestAttr = false;
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      if (/^@Test\b/.test(trimmed)) { sawTestAttr = true; continue; }
      const m = sawTestAttr ? annotatedRe.exec(trimmed) : unannotatedRe?.exec(trimmed);
      if (m) {
        fns.push({ name: m[1]!, line: i + 1, endLine: findBraceBlockEnd(lines, i) });
        sawTestAttr = false;
      } else if (trimmed && !trimmed.startsWith("@") && !trimmed.startsWith("//")) {
        sawTestAttr = false;
      }
    }
  }
  return fns;
}

function classifyPolyglotImports(
  codeLines: readonly string[],
  ext: string,
  genCrateName: string | undefined,
  appCrateName: string | undefined,
): { hasGen: boolean; hasOutside: boolean } {
  let hasGen = false;
  let hasOutside = false;

  const isGenCrate = (crate: string) =>
    crate === "gen" || crate === genCrateName || crate.endsWith("_gen");

  if (ext === ".rs") {
    const joined = codeLines.join("\n");
    for (const m of joined.matchAll(/\b(?:use|extern\s+crate)\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
      const crate = m[1]!;
      if (isGenCrate(crate)) hasGen = true;
      else if (crate === appCrateName || crate === "crate" || crate === "super" || crate === "self") hasOutside = true;
      else if (!RUST_STD_AND_TEST_CRATES.has(crate)) hasOutside = true;
    }
    for (const m of joined.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)::/g)) {
      const crate = m[1]!;
      if (isGenCrate(crate)) hasGen = true;
      else if (crate === appCrateName) hasOutside = true;
    }
    return { hasGen, hasOutside };
  }

  if (ext === ".py") {
    for (const line of codeLines) {
      const fromMatch = /^\s*from\s+(\.*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\b/.exec(line);
      if (fromMatch) {
        const mod = fromMatch[1]!;
        if (mod.startsWith(".")) { hasOutside = true; continue; }
        const top = mod.split(".")[0]!;
        if (top === "gen") hasGen = true;
        else if (!PYTHON_STD_AND_TEST_MODS.has(top)) hasOutside = true;
        continue;
      }
      const impMatch = /^\s*import\s+(.+)$/.exec(line);
      if (impMatch) {
        for (const part of impMatch[1]!.split(",")) {
          const mod = part.trim().split(/\s+as\s+/i, 1)[0]?.trim();
          if (!mod) continue;
          const top = mod.split(".")[0]!;
          if (top === "gen") hasGen = true;
          else if (!PYTHON_STD_AND_TEST_MODS.has(top)) hasOutside = true;
        }
      }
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
  if (ext === ".py") return trimmed.startsWith("#") || trimmed.startsWith("@");
  if (ext === ".rs") return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("#[");
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("@");
}

function readPolyglotSourceLines(ownerRoot: string, file: string): { ext: string; rawLines: string[]; codeLines: string[] } {
  const ext = path.extname(file).toLowerCase();
  const rawLines = readFileWithDigest(path.join(ownerRoot, file)).text.split(/\r?\n/);
  return { ext, rawLines, codeLines: stripLineCommentsByExt(rawLines, ext) };
}

function checkPolyglotDriverOracle(
  ownerRoot: string,
  driverFiles: readonly string[],
  genCrateName: string | undefined,
): string[] {
  const problems: string[] = [];
  const isGenCrate = (crate: string) => crate === "gen" || crate === genCrateName || crate.endsWith("_gen");

  for (const file of driverFiles) {
    const { ext, codeLines } = readPolyglotSourceLines(ownerRoot, file);

    if (ext === ".rs") {
      for (let i = 0; i < codeLines.length; i += 1) {
        const line = codeLines[i]!;
        const useMatch = /\buse\s+([A-Za-z_][A-Za-z0-9_]*)::([^;]+)/.exec(line);
        if (useMatch && isGenCrate(useMatch[1]!)) {
          const rest = useMatch[2]!;
          const firstSeg = rest.split("::")[0]?.trim() ?? "";
          if (firstSeg !== "_conformance" && firstSeg !== "_emulate" && firstSeg !== "_machine" && !firstSeg.endsWith("_machine")) {
            if (/\b(?:step|enabled|inv)\b|\*/.test(rest)) {
              problems.push(`${file}:${i + 1}: imports oracle from ${useMatch[1]}::${rest.trim()}`);
            }
          }
        }
        for (const callMatch of line.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)::([A-Za-z_][A-Za-z0-9_]*)::(step|enabled|inv)\b/g)) {
          if (isGenCrate(callMatch[1]!) && callMatch[2] !== "_conformance" && !callMatch[2]!.endsWith("_machine")) {
            problems.push(`${file}:${i + 1}: calls oracle ${callMatch[0]}`);
          }
        }
      }
    } else if (ext === ".py") {
      const importedOracleMods = new Set<string>();
      for (let i = 0; i < codeLines.length; i += 1) {
        const line = codeLines[i]!;
        const fromMatch = /^\s*from\s+gen\.([A-Za-z_][A-Za-z0-9_]*)\s+import\s+(.+)$/.exec(line);
        if (fromMatch) {
          const mod = fromMatch[1]!;
          const items = fromMatch[2]!;
          if (mod !== "_conformance" && mod !== "_emulate" && mod !== "_machine" && !mod.endsWith("_machine")) {
            if (/\b(?:step|enabled|inv)\b|\*/.test(items)) {
              problems.push(`${file}:${i + 1}: imports oracle from gen.${mod}`);
            }
          }
          continue;
        }
        const impMatch = /^\s*import\s+gen\.([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?/.exec(line);
        if (impMatch) {
          const mod = impMatch[1]!;
          if (mod !== "_conformance" && mod !== "_emulate" && mod !== "_machine" && !mod.endsWith("_machine")) {
            importedOracleMods.add(impMatch[2] ?? `gen.${mod}`);
            problems.push(`${file}:${i + 1}: imports oracle module gen.${mod}`);
          }
          continue;
        }
        for (const mod of importedOracleMods) {
          if (new RegExp(`\\b${escapeRegex(mod)}\\.(?:step|enabled|inv)\\b`).test(line)) {
            problems.push(`${file}:${i + 1}: calls oracle ${mod}`);
          }
        }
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
        if (/\bgen\b.*\b(?:step|enabled|inv)\b/.test(line)) {
          problems.push(`${file}:${i + 1}: references gen oracle directly`);
        }
      }
    }
  }
  return problems;
}

function isPolyglotTestFile(file: string): boolean {
  if (!POLYGLOT_EXT_RE.test(file)) return false;
  if (POLYGLOT_DRIVER_FILE_RE.test(file) || SOLIDITY_GEN_BASE_RE.test(file)) return false;
  return isTestFile(file) || /^tests?\/.*\.t\.sol$/.test(file) || /_test\.rs$/.test(file);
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
  const codeFiles = packageCode(ownerRoot).filter((file) => !/(?:^|\/)(?:venv|lib)\//.test(file));
  const dirCitations = codeFiles.flatMap((file) => cachedFileCitations(dirPrefix + file, path.join(ownerRoot, file), specDir));

  const dangling = missingCitations([...specs], dirCitations);
  if (dangling.length) {
    problems.push([false, "tests", `${dangling.length} citations name no story or rule of the spec`, indent(dangling.join("\n"))]);
  }

  const genCrateName = readCargoPkgNameFromDir(path.join(ownerRoot, "gen"));
  const appCrateName = readCargoPkgNameFromDir(ownerRoot);

  const driverFiles = codeFiles.filter((file) => POLYGLOT_DRIVER_FILE_RE.test(file));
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
  const testFiles = codeFiles.filter(isPolyglotTestFile);

  for (const file of testFiles) {
    const { ext, rawLines, codeLines } = readPolyglotSourceLines(ownerRoot, file);
    const { hasGen, hasOutside } = classifyPolyglotImports(codeLines, ext, genCrateName, appCrateName);
    if (hasGen && !hasOutside) {
      generatedOnly.push(`${dirPrefix}${file}: imports nothing but gen/ and test libraries`);
    }

    const citeLines = citationLinesByFile.get(dirPrefix + file) ?? [];
    const fns = parsePolyglotTestFunctions(rawLines, ext);
    if (fns.length === 0) {
      if (citeLines.length === 0) uncited.push(`${dirPrefix}${file}:1`);
      continue;
    }

    const firstFnLine = fns[0]!.line;
    let firstLeading = firstFnLine;
    while (firstLeading > 1 && isSkippableLeadingLine(rawLines[firstLeading - 2]!.trim(), ext)) {
      firstLeading -= 1;
    }
    const headerCited = citeLines.some((ln) => ln < firstLeading);

    for (const fn of fns) {
      if (headerCited) continue;
      let leadStart = fn.line;
      while (leadStart > 1 && isSkippableLeadingLine(rawLines[leadStart - 2]!.trim(), ext)) {
        leadStart -= 1;
      }
      const covered = citeLines.some((ln) => ln >= leadStart && ln <= fn.endLine);
      if (!covered) uncited.push(`${dirPrefix}${file}:${fn.line}`);
    }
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
    const testFileSet = new Set(testFiles.map((f) => dirPrefix + f));
    const checked = new Set(
      dirCitations
        .filter((c) => {
          const colon = c.at.lastIndexOf(":");
          return testFileSet.has(colon > 0 ? c.at.slice(0, colon) : c.at);
        })
        .map((c) => c.spec),
    );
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

  return { problems, notes, citations: dirCitations };
}
