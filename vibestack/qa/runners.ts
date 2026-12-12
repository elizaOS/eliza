import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cacheDirectory, type TargetLang } from "../config.ts";
import { findBin, localBin, onPath } from "../run.ts";
import { withCargoLock } from "../targets/shared.ts";
import { polyglotTestNames } from "../testing/check.ts";
import { rustTestModule } from "../testing/rust-lex.ts";
import { parseJunitXml, type ParsedJunitTestCase } from "../testing/junit.ts";
import { fileCitations, findCodeBraceBlockEnd, readRawCargoPackageName, scanRustTestFns } from "../util.ts";
import type { QaStory } from "./stories.ts";

export type QaRunnerId = "vitest" | "cargo" | "pytest" | "foundry" | "swift" | "gradle";

export interface QaAssertionResult {
  readonly fullName: string;
  readonly title: string;
  readonly pytestName?: string;
  readonly ancestorTitles?: readonly string[];
  readonly location?: { readonly line: number; readonly column: number };
  readonly status: "passed" | "failed" | "skipped";
  readonly durationMs: number;
  readonly failureMessages: readonly string[];
}

export interface QaFileOutcome {
  readonly passed: boolean;
  readonly durationMs: number;
  readonly messages: readonly string[];
  readonly assertions: readonly QaAssertionResult[];
  readonly testResults?: ReadonlyMap<string, "pass" | "fail">;
}

export interface QaBatchRequest {
  readonly root: string;
  readonly ownerDir: string;
  readonly ownerRelPrefix: string;
  readonly testFiles: readonly string[];
  readonly storiesByFile: ReadonlyMap<string, readonly QaStory[]>;
  readonly specDir: string;
  readonly configPath?: string;
  readonly subProject?: string;
  readonly testNamePattern?: string;
}

export interface QaBatchOutcome {
  readonly runnerId: QaRunnerId;
  readonly exitCode: number;
  readonly reportSuccess?: boolean;
  readonly timedOut?: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly fileResults: ReadonlyMap<string, QaFileOutcome>;
  readonly remediation?: string;
}

export interface QaRunner {
  readonly id: QaRunnerId;
  matchesFile(relFile: string, ownerLang?: TargetLang): boolean;
  runBatch(req: QaBatchRequest): Promise<QaBatchOutcome>;
}

export { parseJunitXml };

const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_TARGET_NAME_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_SWIFT_FILTER_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/;
const SAFE_GRADLE_FILTER_RE = /^[A-Za-z_][A-Za-z0-9_.*$]*$/;
const MISSING_PREBUILD_ERROR_RE = /(?:Cannot find module|Failed to resolve import|ERR_MODULE_NOT_FOUND|ENOENT|Could not resolve)[^\n]*(?:(?:^|[/'"`\s])(?:gen|generated|dist\/test-web|dist)\/|theme\.css)|ModuleNotFoundError:\s*No module named ['"]gen(?:\.|['"])|can't find crate for `[A-Za-z0-9_]*gen`|unresolved import `[A-Za-z0-9_]*gen/i;

function toPosix(rel: string): string {
  return rel.split(path.sep).join("/");
}

function isExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function assertPathWithinRoot(root: string, relFile: string): string {
  if (!relFile || relFile.includes("\0") || path.isAbsolute(relFile)) {
    throw new Error(`QA test path must be relative to project root: ${relFile}`);
  }
  const canonicalRoot = fs.realpathSync(path.resolve(root));
  const abs = path.resolve(canonicalRoot, relFile);
  const rel = path.relative(canonicalRoot, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`QA test path escapes project root: ${relFile}`);
  }
  if (fs.existsSync(abs)) {
    const realAbs = fs.realpathSync(abs);
    const realRel = path.relative(canonicalRoot, realAbs);
    if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw new Error(`QA test path escapes project root via symlink: ${relFile}`);
    }
    return realAbs;
  }
  return abs;
}

export function resolveSafeGradlewPath(root: string, ownerDir: string): string | undefined {
  const canonicalRoot = fs.realpathSync(path.resolve(root));
  const canonicalOwner = fs.realpathSync(path.resolve(ownerDir));
  const ownerRel = path.relative(canonicalRoot, canonicalOwner);
  if (ownerRel.startsWith("..") || path.isAbsolute(ownerRel)) {
    throw new Error(`Gradle owner directory escapes project root: ${ownerDir}`);
  }

  const gradlew = path.join(canonicalOwner, process.platform === "win32" ? "gradlew.bat" : "gradlew");
  const lstat = fs.lstatSync(gradlew, { throwIfNoEntry: false });
  if (!lstat) return undefined;

  let realGradlew: string;
  try {
    realGradlew = fs.realpathSync(gradlew);
  } catch {
    throw new Error(`Gradle wrapper is a broken symlink: ${gradlew}`);
  }

  const relToOwner = path.relative(canonicalOwner, realGradlew);
  const relToRoot = path.relative(canonicalRoot, realGradlew);
  if (
    !relToOwner
    || relToOwner.startsWith("..")
    || path.isAbsolute(relToOwner)
    || !relToRoot
    || relToRoot.startsWith("..")
    || path.isAbsolute(relToRoot)
  ) {
    throw new Error(`Gradle wrapper escapes repository containment: ${gradlew}`);
  }

  if (!isExecutableFile(realGradlew)) {
    throw new Error(`Gradle wrapper is not executable: ${gradlew}`);
  }
  return realGradlew;
}

export function detectMissingPrebuildRemediation(messages: readonly string[]): string | undefined {
  for (const msg of messages) {
    if (MISSING_PREBUILD_ERROR_RE.test(msg)) {
      if (/ModuleNotFoundError:\s*No module named ['"]gen/i.test(msg)) {
        return "Remediation: generated Python modules in gen/ appear missing. Run `vibestack gen` (or `pnpm gen`) before `vibestack qa run`.";
      }
      if (/can't find crate for `[A-Za-z0-9_]*gen`|unresolved import `[A-Za-z0-9_]*gen/i.test(msg)) {
        return "Remediation: generated Rust crate in gen/ appears missing or unbuilt. Run `vibestack gen` and `cargo build` before `vibestack qa run`.";
      }
      return "Remediation: generated or built artifacts appear missing (e.g. gen/, generated/, dist/). Run `vibestack gen` / `pnpm gen` or `pnpm build` before `vibestack qa run`.";
    }
  }
  return undefined;
}

const MAX_VITEST_OUTPUT_CHARS = 64 * 1024;
const DEFAULT_VITEST_TIMEOUT_MS = 300_000;
const SIGKILL_GRACE_MS = 5_000;

function qaSpawnLimits(): { readonly timeoutMs: number; readonly maxOutputChars: number } {
  const configuredTimeout = Number(process.env.VIBESTACK_QA_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : DEFAULT_VITEST_TIMEOUT_MS;
  return { timeoutMs, maxOutputChars: MAX_VITEST_OUTPUT_CHARS };
}

interface SpawnResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

async function spawnSafe(
  bin: string,
  args: readonly string[],
  cwd: string,
  extraEnv?: Readonly<Record<string, string>>,
  limits?: { readonly timeoutMs: number; readonly maxOutputChars: number },
): Promise<SpawnResult> {
  return await new Promise<SpawnResult>((resolve, reject) => {
    const child = spawn(bin, [...args], {
      cwd,
      shell: false,
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", ...(extraEnv ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutTimer = limits && setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), SIGKILL_GRACE_MS);
      killTimer.unref();
    }, limits.timeoutMs);
    timeoutTimer?.unref();

    const clearTimers = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
    };
    const append = (current: string, chunk: Buffer) => {
      const combined = current + chunk.toString("utf8");
      return limits ? combined.slice(-limits.maxOutputChars) : combined;
    };

    child.stdout?.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });
    child.once("error", (error) => {
      clearTimers();
      reject(error);
    });
    child.once("close", (code) => {
      clearTimers();
      resolve({ exitCode: timedOut ? code || 124 : code ?? 1, timedOut, stdout, stderr });
    });
  });
}

function ownerRelativePath(relFile: string, ownerRelPrefix: string): string {
  const norm = relFile.replaceAll("\\", "/");
  return ownerRelPrefix && norm.startsWith(ownerRelPrefix) ? norm.slice(ownerRelPrefix.length) : norm;
}

function findToolchainBin(name: string, extraDirs: readonly string[]): string | undefined {
  const fromPath = onPath(name);
  if (fromPath) return fromPath;
  const exeName = process.platform === "win32" && !name.endsWith(".exe") ? `${name}.exe` : name;
  for (const dir of extraDirs) {
    const candidate = path.join(dir, exeName);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

function envWithPrependedPath(binPath: string): Record<string, string> {
  const dir = path.dirname(binPath);
  const current = process.env.PATH ?? "";
  if (current.split(path.delimiter).includes(dir)) return {};
  return { PATH: current ? `${dir}${path.delimiter}${current}` : dir };
}

export function buildPytestPythonPath(ownerDir: string, existing = process.env.PYTHONPATH): string {
  const parts = [ownerDir];
  const srcDir = path.join(ownerDir, "src");
  if (fs.existsSync(srcDir)) parts.push(srcDir);
  if (existing) parts.push(existing);
  return parts.join(path.delimiter);
}

export function buildSwiftTestFilter(filters: readonly string[]): string | undefined {
  if (filters.length === 0) return undefined;
  if (filters.length === 1) return filters[0]!;
  return `(?:^|[./])(${filters.map((f) => f.replaceAll(".", "[./]")).join("|")})$`;
}

export function matchAssertionToTestName(assertion: QaAssertionResult, testName: string, file?: string): boolean {
  if (assertion.pytestName !== undefined) return assertion.pytestName === testName;
  if (file?.endsWith(".rs")) {
    return assertion.fullName === testName || (assertion.fullName.startsWith(testName + "::")
      && /^(?:case_\d+|\w+_\d+_)/.test(assertion.fullName.slice(testName.length + 2)));
  }
  if (assertion.fullName === testName || assertion.title === testName) return true;
  const baseTitle = assertion.title.replace(/\(.*\)$/, "").split("[", 1)[0]!;
  if (baseTitle === testName) return true;
  if (assertion.fullName.endsWith(`::${testName}`) || assertion.fullName.endsWith(`.${testName}`) || assertion.fullName.endsWith(`/${testName}`)) {
    return true;
  }
  const baseFull = assertion.fullName.replace(/\(.*\)$/, "").split("[", 1)[0]!;
  return baseFull === testName || baseFull.endsWith(`::${testName}`) || baseFull.endsWith(`.${testName}`) || baseFull.endsWith(`/${testName}`);
}

interface PolyglotTestSpan {
  readonly name: string;
  readonly startLine: number;
  readonly endLine: number;
}

function scanKotlinTestFns(lines: readonly string[]): { name: string; lineIdx: number }[] {
  const found: { name: string; lineIdx: number }[] = [];
  let sawTestAnno = false;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (/^@Test\b/.test(trimmed)) { sawTestAnno = true; continue; }
    if (!sawTestAnno) continue;
    const fnMatch = /^(?:(?:public|internal|override|suspend)\s+)*fun\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
    if (fnMatch) {
      found.push({ name: fnMatch[1]!, lineIdx: i });
      sawTestAnno = false;
    } else if (trimmed && !trimmed.startsWith("@") && !trimmed.startsWith("//")) {
      sawTestAnno = false;
    }
  }
  return found;
}

function readExistingLines(absFile: string): { text: string; lines: string[] } | undefined {
  if (!fs.existsSync(absFile)) return undefined;
  try {
    const text = fs.readFileSync(absFile, "utf8");
    return { text, lines: text.split(/\r?\n/) };
  } catch {
    return undefined;
  }
}

function parsePolyglotTestSpans(lines: readonly string[], runnerId: QaRunnerId): { spans: PolyglotTestSpan[]; isSkippable: (t: string) => boolean } {
  const spans: PolyglotTestSpan[] = [];
  if (runnerId === "foundry") {
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^\s*function\s+((?:test|invariant)[A-Za-z0-9_]*)\s*\(/.exec(lines[i]!);
      if (m) spans.push({ name: m[1]!, startLine: i + 1, endLine: findCodeBraceBlockEnd(lines, i, ".sol") });
    }
    return { spans, isSkippable: (t) => !t || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") };
  }
  if (runnerId === "swift") {
    let currentClass = "";
    for (let i = 0; i < lines.length; i += 1) {
      const clsMatch = /^\s*(?:public\s+|internal\s+|final\s+)*class\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(lines[i]!);
      if (clsMatch) currentClass = clsMatch[1]!;
      const fnMatch = /^\s*(?:override\s+)?func\s+(test[A-Za-z0-9_]*)\s*\(/.exec(lines[i]!);
      if (fnMatch) {
        spans.push({
          name: currentClass ? `${currentClass}.${fnMatch[1]!}` : fnMatch[1]!,
          startLine: i + 1,
          endLine: findCodeBraceBlockEnd(lines, i, ".swift"),
        });
      }
    }
    return { spans, isSkippable: isCStyleAnnotationSkippable };
  }
  if (runnerId === "gradle") {
    for (const fn of scanKotlinTestFns(lines)) {
      spans.push({ name: fn.name, startLine: fn.lineIdx + 1, endLine: findCodeBraceBlockEnd(lines, fn.lineIdx, ".kt") });
    }
    return { spans, isSkippable: isCStyleAnnotationSkippable };
  }
  return { spans, isSkippable: () => false };
}

/**
 * Map each selected story in a shared polyglot test file (`.rs`, `.py`, `.t.sol`, `.swift`, `.kt`)
 * to the specific test functions citing that story or its rules for per-story pass/fail attribution.
 */
export function resolvePolyglotStoryTests(
  absFile: string,
  runnerId: QaRunnerId,
  selectedStories: readonly QaStory[],
  specDir = "spec",
): Map<string, string[]> | undefined {
  if (runnerId === "vitest" || selectedStories.length === 0) return undefined;
  const loaded = readExistingLines(absFile);
  if (!loaded) return undefined;
  const { text, lines } = loaded;
  const linesByStory = storyCitationLines(absFile, text, selectedStories, specDir);
  if (!linesByStory) return undefined;
  const result = new Map<string, string[]>();
  if (runnerId === "cargo" || runnerId === "pytest") {
    const tests = polyglotTestNames(absFile, specDir);
    const prefix = runnerId === "cargo" ? rustTestModule(absFile)?.prefix ?? "" : "";
    for (const [storyId, citeLines] of linesByStory) {
      const names = new Set(citeLines.flatMap((line) => tests.get(line) ?? []));
      if (names.size) result.set(storyId, [...names].map((name) => prefix + name).sort());
    }
    return result.size ? result : undefined;
  }
  const { spans, isSkippable } = parsePolyglotTestSpans(lines, runnerId);
  if (spans.length === 0) return undefined;
  const spanByStart = new Map<number, PolyglotTestSpan>(spans.map((s) => [s.startLine, s]));

  for (const [storyId, citeLines] of linesByStory) {
    const names = new Set<string>();
    for (const citeLine of citeLines) {
      let matched = spanByStart.get(citeLine);
      if (!matched) {
        for (let ln = citeLine + 1; ln <= lines.length; ln += 1) {
          const candidate = spanByStart.get(ln);
          if (candidate) { matched = candidate; break; }
          if (!isSkippable(lines[ln - 1]!.trim())) break;
        }
      }
      if (!matched) {
        matched = spans.find((s) => s.startLine <= citeLine && citeLine <= s.endLine);
      }
      if (matched) names.add(matched.name);
    }
    if (names.size > 0) result.set(storyId, [...names].sort());
  }

  return result.size > 0 ? result : undefined;
}

export function assertionFailure(fullName: string, failures: readonly string[]): string {
  const detail = failures.join("\n").trim();
  return detail ? `${detail} (${fullName})` : fullName;
}

function summarizeAssertions(
  assertions: readonly QaAssertionResult[],
  fallbackPassed: boolean,
  fallbackDurationMs: number,
  fallbackMessage?: string,
): QaFileOutcome {
  if (assertions.length === 0) {
    return {
      passed: fallbackPassed,
      durationMs: fallbackDurationMs,
      messages: fallbackPassed ? [] : [fallbackMessage || "test run failed"],
      assertions: [],
    };
  }
  const messages: string[] = [];
  const testResults = new Map<string, "pass" | "fail">();
  let hasFailed = false;
  let durationMs = 0;
  for (const a of assertions) {
    durationMs += a.durationMs;
    if (a.status === "passed" || a.status === "failed") {
      const status = a.status === "passed" ? "pass" : "fail";
      testResults.set(a.fullName, status);
      testResults.set(a.title, status);
    }
    if (a.status === "failed") {
      hasFailed = true;
      messages.push(assertionFailure(a.fullName, a.failureMessages));
    }
  }
  const allSkipped = assertions.length > 0 && assertions.every((a) => a.status === "skipped");
  if (allSkipped) {
    messages.push(`all ${assertions.length} test(s) were skipped or not executed`);
  }
  const passed = !hasFailed && !allSkipped && fallbackPassed;
  if (!passed && messages.length === 0 && fallbackMessage) messages.push(fallbackMessage);
  return {
    passed,
    durationMs: durationMs || fallbackDurationMs,
    messages,
    assertions,
    ...(testResults.size > 0 ? { testResults } : {}),
  };
}

function storyCitationLines(
  absFile: string,
  text: string,
  selectedStories: readonly QaStory[],
  specDir: string,
): Map<string, number[]> | undefined {
  if (selectedStories.length === 0) return undefined;
  const rows = fileCitations(absFile, text, specDir);
  if (rows.length === 0) return undefined;

  const targetToStoryIds = new Map<string, string[]>();
  const add = (key: string, storyId: string) => {
    const list = targetToStoryIds.get(key);
    if (list) list.push(storyId);
    else targetToStoryIds.set(key, [storyId]);
  };
  for (const story of selectedStories) {
    for (const title of story.citationHeadings) add(`${story.spec}\0${title}`, story.id);
  }

  const linesByStory = new Map<string, number[]>();
  for (const story of selectedStories) linesByStory.set(story.id, []);
  for (const row of rows) {
    const matched = targetToStoryIds.get(`${row.spec}\0${row.heading}`);
    if (!matched?.length) continue;
    const colon = row.at.lastIndexOf(":");
    const lineNum = colon > 0 ? Number.parseInt(row.at.slice(colon + 1), 10) : NaN;
    if (!Number.isFinite(lineNum)) return undefined;
    for (const storyId of matched) linesByStory.get(storyId)!.push(lineNum);
  }
  return linesByStory;
}

function extractCitedTestNames(
  absFile: string,
  selectedStories: readonly QaStory[],
  specDir: string,
  options: {
    readonly allTests: (lines: readonly string[]) => Map<number, string>;
    readonly isSkippableBetween: (trimmed: string, lineNum: number) => boolean;
    readonly validateName: (name: string) => boolean;
  },
): string[] | undefined {
  if (selectedStories.length === 0) return undefined;
  const loaded = readExistingLines(absFile);
  if (!loaded) return undefined;
  const { text, lines } = loaded;
  const testAtLine = options.allTests(lines);
  if (testAtLine.size < 2) return undefined;

  const linesByStory = storyCitationLines(absFile, text, selectedStories, specDir);
  if (!linesByStory) return undefined;

  const selectedNames = new Set<string>();
  for (const citeLines of linesByStory.values()) {
    if (citeLines.length === 0) return undefined;
    let mappedForStory = false;
    for (const citeLine of citeLines) {
      let foundName = testAtLine.get(citeLine);
      if (!foundName) {
        for (let ln = citeLine + 1; ln <= lines.length; ln++) {
          const candidate = testAtLine.get(ln);
          if (candidate) {
            foundName = candidate;
            break;
          }
          if (!options.isSkippableBetween(lines[ln - 1]!.trim(), ln)) break;
        }
      }
      if (!foundName || !options.validateName(foundName)) return undefined;
      selectedNames.add(foundName);
      mappedForStory = true;
    }
    if (!mappedForStory) return undefined;
  }

  if (selectedNames.size === 0 || selectedNames.size >= testAtLine.size) return undefined;
  return [...selectedNames].sort();
}

function missingToolOutcome(runnerId: QaRunnerId, stderr: string, remediation: string): QaBatchOutcome {
  return { runnerId, exitCode: 127, stdout: "", stderr, durationMs: 0, fileResults: new Map(), remediation };
}

interface SpawnAccumulator {
  overallExit: number;
  anyTimedOut: boolean;
  readonly stdout: string[];
  readonly stderr: string[];
}

function recordSpawn(acc: SpawnAccumulator, res: SpawnResult): void {
  if (res.timedOut) acc.anyTimedOut = true;
  if (res.exitCode !== 0) acc.overallExit = res.exitCode;
  if (res.stdout) acc.stdout.push(res.stdout);
  if (res.stderr) acc.stderr.push(res.stderr);
}

function finalizeAccBatchOutcome(
  runnerId: QaRunnerId,
  acc: SpawnAccumulator,
  started: number,
  fileResults: Map<string, QaFileOutcome>,
): QaBatchOutcome {
  const stdout = acc.stdout.join("\n");
  const stderr = acc.stderr.join("\n");
  const remediation = detectMissingPrebuildRemediation([stderr, stdout]);
  return {
    runnerId,
    exitCode: acc.overallExit,
    timedOut: acc.anyTimedOut,
    stdout,
    stderr,
    durationMs: Math.round(performance.now() - started),
    fileResults,
    ...(remediation ? { remediation } : {}),
  };
}

function recordFoundryFileResult(
  parsed: ReadonlyMap<string, QaFileOutcome>,
  relFile: string,
  localRel: string,
  res: SpawnResult,
  durationMs: number,
  timeoutMs: number,
  fileResults: Map<string, QaFileOutcome>,
): void {
  const matched = parsed.get(localRel)
    ?? parsed.get(relFile)
    ?? [...parsed.entries()].find(([k]) => k.endsWith(`/${localRel}`))?.[1];
  if (matched && !res.timedOut) {
    fileResults.set(relFile, matched);
    return;
  }
  const fallbackMsg = res.timedOut ? `forge test timed out after ${timeoutMs}ms` : `${res.stderr}\n${res.stdout}`.trim().slice(-2000);
  fileResults.set(relFile, summarizeAssertions([], res.exitCode === 0 && !res.timedOut, durationMs, fallbackMsg));
}

async function runClassJunitRunner(
  runnerId: QaRunnerId,
  bin: string,
  args: readonly string[],
  req: QaBatchRequest,
  started: number,
  readXmlReports: () => readonly string[],
): Promise<QaBatchOutcome> {
  const res = await spawnSafe(bin, args, req.ownerDir, undefined, qaSpawnLimits());
  const durationMs = Math.round(performance.now() - started);
  const assertionsByFile = new Map<string, QaAssertionResult[]>(req.testFiles.map((f) => [f, []]));
  const classToFile = buildClassToFileMap(req.root, req.testFiles);
  for (const xml of readXmlReports()) {
    appendJunitClassAssertions(xml, req.testFiles, assertionsByFile, classToFile);
  }
  return finalizeClassJunitBatch(runnerId, req.testFiles, assertionsByFile, res, durationMs);
}

function finalizeClassJunitBatch(
  runnerId: QaRunnerId,
  testFiles: readonly string[],
  assertionsByFile: ReadonlyMap<string, QaAssertionResult[]>,
  res: SpawnResult,
  durationMs: number,
): QaBatchOutcome {
  const fileResults = new Map<string, QaFileOutcome>();
  const fallbackMsg = res.timedOut
    ? `${runnerId} batch timed out`
    : `${res.stderr}\n${res.stdout}`.trim().slice(-2000);
  for (const f of testFiles) {
    const list = assertionsByFile.get(f) ?? [];
    if (list.length > 0 || res.exitCode !== 0 || res.timedOut) {
      fileResults.set(f, summarizeAssertions(list, res.exitCode === 0 && !res.timedOut, durationMs, fallbackMsg));
    }
  }
  const remediation = detectMissingPrebuildRemediation([res.stderr, res.stdout]);
  return {
    runnerId,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    stdout: res.stdout,
    stderr: res.stderr,
    durationMs,
    fileResults,
    ...(remediation ? { remediation } : {}),
  };
}

function buildClassToFileMap(root: string, testFiles: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const relFile of testFiles) {
    const loaded = readExistingLines(path.join(root, relFile));
    if (!loaded) continue;
    for (const line of loaded.lines) {
      const m = /^\s*(?:public\s+|internal\s+|private\s+|open\s+|final\s+)*(?:class|struct)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(line);
      if (m && !map.has(m[1]!)) map.set(m[1]!, relFile);
    }
  }
  return map;
}

function appendJunitClassAssertions(
  xml: string,
  testFiles: readonly string[],
  assertionsByFile: Map<string, QaAssertionResult[]>,
  classToFile?: ReadonlyMap<string, string>,
): void {
  for (const tc of parseJunitXml(xml)) {
    const mapped = mapClassTestToRelFile(tc.classname, testFiles, classToFile);
    if (!mapped) continue;
    assertionsByFile.get(mapped)!.push({
      fullName: tc.classname ? `${tc.classname}.${tc.name}` : tc.name,
      title: tc.name,
      status: tc.status,
      durationMs: tc.durationMs,
      failureMessages: tc.failureMessages,
    });
  }
}

function extractLineRegexTestNames(
  absFile: string,
  stories: readonly QaStory[],
  specDir: string,
  pattern: RegExp,
  isSkippableBetween: (trimmed: string) => boolean,
): string[] | undefined {
  return extractCitedTestNames(absFile, stories, specDir, {
    allTests: (lines) => {
      const map = new Map<number, string>();
      for (let i = 0; i < lines.length; i++) {
        const m = pattern.exec(lines[i]!);
        if (m) map.set(i + 1, m[1]!);
      }
      return map;
    },
    isSkippableBetween,
    validateName: (n) => SAFE_IDENT_RE.test(n),
  });
}

// ---------------------------------------------------------------------------
// 1. Vitest Runner
// ---------------------------------------------------------------------------

interface VitestJsonAssertionResult {
  location?: QaAssertionResult["location"];
  ancestorTitles?: string[];
  fullName?: string;
  title?: string;
  status?: string;
  duration?: number;
  failureMessages?: string[];
}

interface VitestJsonFileResult {
  name?: string;
  status?: string;
  message?: string;
  startTime?: number;
  endTime?: number;
  assertionResults?: VitestJsonAssertionResult[];
}

const JS_TEST_EXT_RE = /\.(?:[cm]?[jt]sx?|vibex?)$/;

export const vitestRunner: QaRunner = {
  id: "vitest",
  matchesFile(relFile: string, ownerLang?: TargetLang): boolean {
    if (JS_TEST_EXT_RE.test(relFile)) return true;
    return ownerLang === "ts" || ownerLang === "vibelang";
  },
  async runBatch(req: QaBatchRequest): Promise<QaBatchOutcome> {
    for (const relFile of req.testFiles) assertPathWithinRoot(req.root, relFile);
    const configPath = req.configPath
      ? assertPathWithinRoot(req.root, toPosix(path.relative(req.root, req.configPath)))
      : undefined;
    const vitestBin = localBin("vitest", req.ownerDir) ?? findBin("vitest", req.root);
    if (!vitestBin) {
      throw new Error("vitest is not installed; run pnpm install");
    }

    const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-qa-vitest-"));
    const reportFile = path.join(reportDir, "report.json");
    const started = performance.now();
    const pkgRelFiles = req.testFiles.map((file) => ownerRelativePath(file, req.ownerRelPrefix));

    const args = [
      "run",
      ...(configPath ? ["-c", configPath] : []),
      ...(req.subProject ? ["--project", req.subProject] : []),
      ...(req.testNamePattern ? ["-t", req.testNamePattern] : []),
      "--includeTaskLocation",
      "--reporter=json",
      "--outputFile",
      reportFile,
      ...pkgRelFiles,
    ];

    try {
      const limits = qaSpawnLimits();
      const timeoutMs = limits.timeoutMs;
      const result = await spawnSafe(vitestBin, args, req.ownerDir, undefined, limits);
      const durationMs = Math.round(performance.now() - started);
      const fileResults = new Map<string, QaFileOutcome>();
      const realRoot = fs.realpathSync(req.root);
      let reportSuccess: boolean | undefined;

      if (fs.existsSync(reportFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(reportFile, "utf8")) as {
            success?: boolean;
            testResults?: VitestJsonFileResult[];
          };
          if (typeof parsed.success === "boolean") reportSuccess = parsed.success;
          for (const item of parsed.testResults ?? []) {
            if (!item.name) continue;
            let realFile = item.name;
            try { realFile = fs.realpathSync(item.name); } catch { /* keep raw path */ }
            const key = toPosix(path.relative(realRoot, realFile));
            const messages: string[] = [];
            if (item.message) messages.push(item.message.trim());
            const assertions: QaAssertionResult[] = [];
            for (const assertion of item.assertionResults ?? []) {
              const fullName = assertion.fullName || assertion.title || "test";
              const title = assertion.title || fullName;
              const rawStatus = assertion.status || "failed";
              const status: "passed" | "failed" | "skipped" =
                rawStatus === "passed" ? "passed" : rawStatus === "skipped" || rawStatus === "pending" || rawStatus === "todo" ? "skipped" : "failed";
              const dur = typeof assertion.duration === "number" && Number.isFinite(assertion.duration)
                ? Math.max(0, assertion.duration)
                : 0;
              const failures = assertion.failureMessages ?? [];
              assertions.push({
                fullName, title, status, durationMs: dur, failureMessages: failures,
                ancestorTitles: assertion.ancestorTitles, location: assertion.location,
              });
              if (status === "failed") {
                messages.push(assertionFailure(fullName, failures));
              }
            }
            const fileDurationMs =
              typeof item.startTime === "number"
              && typeof item.endTime === "number"
              && Number.isFinite(item.endTime - item.startTime)
                ? Math.max(0, Math.round(item.endTime - item.startTime))
                : Math.max(0, Math.round(assertions.reduce((sum, a) => sum + a.durationMs, 0)));
            const allSkipped = assertions.every((assertion) => assertion.status === "skipped");
            if (allSkipped && item.status === "passed") {
              messages.push(`all ${assertions.length} test(s) were skipped or not executed (${key})`);
            }
            if (result.timedOut) messages.push(`vitest batch timed out after ${timeoutMs}ms (${key})`);
            fileResults.set(key, {
              passed: item.status === "passed" && !allSkipped && !result.timedOut,
              durationMs: fileDurationMs,
              messages,
              assertions,
            });
          }
        } catch {
          // Fall back to process exit code below.
        }
      }

      const allMsgs = [...fileResults.values()].flatMap((r) => r.messages);
      const remediation = detectMissingPrebuildRemediation([...allMsgs, result.stderr, result.stdout]);
      return {
        runnerId: "vitest",
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        ...(reportSuccess !== undefined ? { reportSuccess } : {}),
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs,
        fileResults,
        ...(remediation ? { remediation } : {}),
      };
    } finally {
      fs.rmSync(reportDir, { recursive: true, force: true });
    }
  },
};

// ---------------------------------------------------------------------------
// 2. Cargo Runner (prefers cargo-nextest libtest-json-plus, fallback cargo test)
// ---------------------------------------------------------------------------

/** Parse `cargo nextest run --message-format libtest-json-plus` NDJSON stdout into QA assertions. */
export function parseCargoNextestJson(stdout: string): QaAssertionResult[] {
  return parseCargoNextestJsonWithTargets(stdout).map(({ assertion }) => assertion);
}

interface NextestParsedEvent {
  readonly binaryTarget?: string;
  readonly assertion: QaAssertionResult;
}

function extractNextestBinaryTarget(rawName: string): { readonly binaryTarget?: string; readonly testName: string } {
  const dollar = rawName.indexOf("$");
  if (dollar <= 0) return { testName: rawName };
  const binaryId = rawName.slice(0, dollar);
  const testName = rawName.slice(dollar + 1) || rawName;
  const sep = binaryId.lastIndexOf("::");
  return {
    binaryTarget: sep >= 0 ? binaryId.slice(sep + 2) : "lib",
    testName,
  };
}

function parseJsonLines(stdout: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      records.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      continue;
    }
  }
  return records;
}

function parseCargoNextestJsonWithTargets(stdout: string): NextestParsedEvent[] {
  const events: NextestParsedEvent[] = [];
  for (const evt of parseJsonLines(stdout)) {
    if (evt.type !== "test") continue;
    const eventKind = evt.event;
    if (eventKind !== "ok" && eventKind !== "failed" && eventKind !== "ignored") continue;
    const rawName = typeof evt.name === "string" ? evt.name : "test";
    const { binaryTarget, testName } = extractNextestBinaryTarget(rawName);
    const fullName = testName;
    const title = fullName.split("::").at(-1) ?? fullName;
    const status: "passed" | "failed" | "skipped" =
      eventKind === "ok" ? "passed" : eventKind === "ignored" ? "skipped" : "failed";
    const execTime = typeof evt.exec_time === "number" && Number.isFinite(evt.exec_time) ? evt.exec_time : 0;
    const durationMs = Math.max(0, Math.round(execTime * 1000));
    const failureMessages: string[] = [];
    if (status === "failed") {
      const out = [
        typeof evt.stdout === "string" ? evt.stdout.trim() : "",
        typeof evt.stderr === "string" ? evt.stderr.trim() : "",
      ].filter(Boolean).join("\n");
      failureMessages.push(out || `${fullName} failed`);
    }
    events.push({ binaryTarget, assertion: { fullName, title, status, durationMs, failureMessages } });
  }
  return events;
}

/** Read raw `[package] name` (preserving hyphens) from a `Cargo.toml` file. */
export function readCargoManifestPackageName(cargoTomlPath: string): string | undefined {
  return readRawCargoPackageName(cargoTomlPath);
}

interface CargoFileTarget {
  readonly relFile: string;
  readonly localRel: string;
  readonly absFile: string;
  readonly crateDir: string;
  readonly packageName?: string;
  readonly targetKind: "test" | "lib" | "bin" | "all";
  readonly testTargetName?: string;
  readonly surgicalFns?: readonly string[];
  readonly ambiguousModule?: string;
}

export function resolveCargoFileTarget(
  root: string,
  ownerDir: string,
  ownerRelPrefix: string,
  relFile: string,
  stories: readonly QaStory[],
  specDir: string,
): CargoFileTarget {
  const localRel = ownerRelativePath(relFile, ownerRelPrefix);
  const absFile = path.join(root, relFile);
  const resolvedOwner = path.resolve(ownerDir);
  let crateDir = resolvedOwner;
  let packageName: string | undefined;

  for (let cur = path.dirname(path.resolve(ownerDir, localRel)); ; cur = path.dirname(cur)) {
    const candidate = path.join(cur, "Cargo.toml");
    const found = readCargoManifestPackageName(candidate);
    if (found && SAFE_TARGET_NAME_RE.test(found)) {
      packageName = found;
      crateDir = cur;
      break;
    }
    if (cur === resolvedOwner || cur === path.dirname(cur)) break;
  }

  const module = rustTestModule(absFile);
  const crateRel = toPosix(path.relative(crateDir, module?.entry ?? absFile));
  const integrationMatch = /^tests\/([^/]+)(?:\/main)?\.rs$/.exec(crateRel)
    ?? (packageName ? null : /^(?:.*\/)?tests\/([^/]+)\.rs$/.exec(localRel));
  let targetKind: "test" | "lib" | "bin" | "all" = "all";
  let testTargetName: string | undefined;
  const binName = crateRel === "src/main.rs" ? packageName : /^src\/bin\/([^/]+?)(?:\/main)?\.rs$/.exec(crateRel)?.[1];
  if (integrationMatch && SAFE_TARGET_NAME_RE.test(integrationMatch[1]!)) {
    targetKind = "test";
    testTargetName = integrationMatch[1]!;
  } else if (binName && SAFE_TARGET_NAME_RE.test(binName)) {
    targetKind = "bin";
    testTargetName = binName;
  } else if (crateRel.startsWith("src/") && fs.existsSync(path.join(crateDir, "src/lib.rs"))) {
    targetKind = "lib";
  }

  if (module?.ambiguous) return { relFile, localRel, absFile, crateDir, packageName, targetKind, testTargetName, ambiguousModule: module.prefix.slice(0, -2) };
  const surgicalFns = resolveRustSurgicalFunctions(absFile, stories, specDir, !module && targetKind !== "all");
  return { relFile, localRel, absFile, crateDir, packageName, targetKind, testTargetName, surgicalFns };
}

interface CargoCompiledArtifact {
  readonly executable: string;
  readonly targetName: string;
  readonly targetKinds: readonly string[];
  readonly srcPath?: string;
}

/** Extract compiled test executables from `cargo test --no-run --message-format=json*` NDJSON stdout. */
export function parseCargoArtifactExecutables(stdout: string): CargoCompiledArtifact[] {
  const artifacts: CargoCompiledArtifact[] = [];
  for (const evt of parseJsonLines(stdout)) {
    if (evt.reason !== "compiler-artifact") continue;
    if (typeof evt.executable !== "string" || !evt.executable) continue;
    const profile = evt.profile as Record<string, unknown> | undefined;
    if (profile && profile.test === false) continue;
    const target = evt.target as Record<string, unknown> | undefined;
    const targetName = typeof target?.name === "string" ? target.name : "";
    const targetKinds = Array.isArray(target?.kind)
      ? target.kind.filter((k): k is string => typeof k === "string")
      : [];
    const srcPath = typeof target?.src_path === "string" ? target.src_path : undefined;
    artifacts.push({ executable: evt.executable, targetName, targetKinds, srcPath });
  }
  return artifacts;
}

function buildCargoTargetArgs(targets: readonly CargoFileTarget[]): string[] {
  const args: string[] = [];
  const seenTests = new Set<string>();
  let includeLib = false;
  for (const t of targets) {
    const id = t.targetKind + ":" + t.testTargetName;
    if ((t.targetKind === "test" || t.targetKind === "bin") && t.testTargetName && !seenTests.has(id)) {
      seenTests.add(id);
      args.push("--" + t.targetKind, t.testTargetName);
    } else if (t.targetKind === "lib") {
      includeLib = true;
    }
  }
  if (includeLib) args.push("--lib");
  return args;
}

function matchCompiledArtifact(
  target: CargoFileTarget,
  artifacts: readonly CargoCompiledArtifact[],
): CargoCompiledArtifact | undefined {
  let realAbs: string | undefined;
  try { realAbs = fs.realpathSync(target.absFile); } catch { realAbs = path.resolve(target.absFile); }
  for (const art of artifacts) {
    if (!art.srcPath) continue;
    let artReal: string;
    try { artReal = fs.realpathSync(art.srcPath); } catch { artReal = path.resolve(art.srcPath); }
    if (artReal === realAbs) return art;
  }
  if ((target.targetKind === "test" || target.targetKind === "bin") && target.testTargetName) {
    return artifacts.find((art) => art.targetKinds.includes(target.targetKind) && art.targetName === target.testTargetName);
  }
  if (target.targetKind === "lib") {
    return artifacts.find((art) => art.targetKinds.some((k) => k === "lib" || k === "rlib" || k === "proc-macro"));
  }
  return undefined;
}

/** Parse standard `cargo test` text output (`test <name> ... ok|FAILED|ignored`) into QA assertions. */
export function parseCargoTestOutput(stdout: string, stderr = ""): QaAssertionResult[] {
  const failureDetails = new Map<string, string>();
  const combined = `${stdout}\n${stderr}`;
  const detailRe = /^---- (\S+) stdout ----\r?\n([\s\S]*?)(?=^---- \S+ stdout ----|^failures:|^test result:|(?![\s\S]))/gm;
  for (const match of combined.matchAll(detailRe)) {
    const name = match[1]!;
    const body = match[2]!.trim();
    if (body) failureDetails.set(name, body);
  }

  const assertions: QaAssertionResult[] = [];
  const lineRe = /^test\s+([A-Za-z0-9_:$<>-]+)(?: - should panic)?\s+\.\.\.\s+(ok|FAILED|ignored)\b/gm;
  const harness = stdout.replace(/^failures:\r?\n[\s\S]*?(?=^test result:|(?![\s\S]))/gm, "");
  for (const match of harness.matchAll(lineRe)) {
    const fullName = match[1]!;
    const rawStatus = match[2]!;
    const title = fullName.split("::").at(-1) ?? fullName;
    const status: "passed" | "failed" | "skipped" =
      rawStatus === "ok" ? "passed" : rawStatus === "ignored" ? "skipped" : "failed";
    const detail = failureDetails.get(fullName);
    assertions.push({
      fullName,
      title,
      status,
      durationMs: 0,
      failureMessages: status === "failed" ? [detail || `${fullName} failed`] : [],
    });
  }
  return assertions;
}

function resolveRustSurgicalFunctions(absFile: string, stories: readonly QaStory[], specDir: string, targetRoot: boolean): string[] | undefined {
  const mapped = resolvePolyglotStoryTests(absFile, "cargo", stories, specDir);
  if (!mapped || !stories.every((story) => mapped.has(story.id))) return undefined;
  const selected = new Set([...mapped.values()].flat());
  const lines = readExistingLines(absFile)?.lines;
  if (!lines || (targetRoot && selected.size >= scanRustTestFns(lines).length)) return undefined;
  if ([...selected].some((name) => name.split("::").some((part) => !SAFE_IDENT_RE.test(part)))) return undefined;
  return [...selected].sort();
}

function cargoTestFilters(target: CargoFileTarget): readonly string[] {
  if (!target.surgicalFns?.length) return [];
  if (/\brstest\b/.test(fs.readFileSync(target.absFile, "utf8"))) return target.surgicalFns;
  return ["--exact", ...target.surgicalFns];
}

export const cargoRunner: QaRunner = {
  id: "cargo",
  matchesFile(relFile: string, ownerLang?: TargetLang): boolean {
    if (relFile.endsWith(".rs")) return true;
    return ownerLang === "rust" || ownerLang === "solana";
  },
  async runBatch(req: QaBatchRequest): Promise<QaBatchOutcome> {
    for (const relFile of req.testFiles) assertPathWithinRoot(req.root, relFile);
    const cargoExtraDirs = [path.join(os.homedir(), ".cargo", "bin")];
    const cargoBin = findToolchainBin("cargo", cargoExtraDirs);
    if (!cargoBin) {
      return missingToolOutcome(
        "cargo",
        "cargo binary not found on PATH or in ~/.cargo/bin",
        "Install Rust toolchain (cargo) via rustup before running Rust QA tests.",
      );
    }

    const basePathEnv = envWithPrependedPath(cargoBin);
    const sccacheBin = !process.env.RUSTC_WRAPPER ? findToolchainBin("sccache", cargoExtraDirs) : undefined;
    const cargoPathEnv: Record<string, string> = {
      ...basePathEnv,
      RUST_TEST_NOCAPTURE: "0",
      ...(sccacheBin ? { RUSTC_WRAPPER: sccacheBin } : {}),
    };
    const limits = qaSpawnLimits();
    const useNextest = Boolean(findToolchainBin("cargo-nextest", cargoExtraDirs));
    const started = performance.now();
    const fileResults = new Map<string, QaFileOutcome>();
    const acc: SpawnAccumulator = { overallExit: 0, anyTimedOut: false, stdout: [], stderr: [] };

    const byPackage = new Map<string, CargoFileTarget[]>();
    for (const relFile of req.testFiles) {
      const stories = req.storiesByFile.get(relFile) ?? [];
      const target = resolveCargoFileTarget(req.root, req.ownerDir, req.ownerRelPrefix, relFile, stories, req.specDir);
      if (target.ambiguousModule) {
        acc.overallExit = 1;
        fileResults.set(relFile, summarizeAssertions([], false, 0,
          `Ambiguous Rust module ${target.ambiguousModule} in ${relFile}. Give each source a unique module name and keep its cited tests in a single Cargo target.`));
        continue;
      }
      const key = target.packageName ?? "";
      const list = byPackage.get(key) ?? [];
      list.push(target);
      byPackage.set(key, list);
    }

    const runSingleFallback = async (target: CargoFileTarget, pkgArgs: readonly string[]): Promise<void> => {
      const targetArgs = buildCargoTargetArgs([target]);
      const fileStart = performance.now();
      const args = [
        "test",
        "--no-fail-fast",
        ...pkgArgs,
        ...targetArgs,
        "--",
        ...cargoTestFilters(target),
      ];
      const res = await withCargoLock(req.ownerDir, () => spawnSafe(cargoBin, args, req.ownerDir, cargoPathEnv, limits));
      const assertions = parseCargoTestOutput(res.stdout, res.stderr);
      const fileDurationMs = Math.round(performance.now() - fileStart);
      recordSpawn(acc, res);
      const fallbackMsg = res.timedOut ? `cargo test timed out after ${limits.timeoutMs}ms` : `${res.stderr}\n${res.stdout}`.trim().slice(-2000);
      fileResults.set(target.relFile, summarizeAssertions(assertions, res.exitCode === 0 && !res.timedOut, fileDurationMs, fallbackMsg));
    };

    for (const [pkgKey, pkgTargets] of byPackage) {
      const pkgArgs = pkgKey ? ["--package", pkgKey] : [];

      if (useNextest) {
        const wholeTargets = pkgTargets.filter((t) => !t.surgicalFns?.length);
        const surgicalTargets = pkgTargets.filter((t) => Boolean(t.surgicalFns?.length));

        if (wholeTargets.length > 0) {
          const targetArgs = buildCargoTargetArgs(wholeTargets);
          const batchStart = performance.now();
          const args = [
            "nextest",
            "run",
            "--message-format",
            "libtest-json-plus",
            "--no-fail-fast",
            ...pkgArgs,
            ...targetArgs,
          ];
          const res = await withCargoLock(req.ownerDir, () =>
            spawnSafe(cargoBin, args, req.ownerDir, { ...cargoPathEnv, NEXTEST_EXPERIMENTAL_LIBTEST_JSON: "1" }, limits));
          const batchDurationMs = Math.round(performance.now() - batchStart);
          recordSpawn(acc, res);

          const events = parseCargoNextestJsonWithTargets(res.stdout);
          const fallbackMsg = res.timedOut ? `cargo nextest timed out after ${limits.timeoutMs}ms` : `${res.stderr}\n${res.stdout}`.trim().slice(-2000);
          if (wholeTargets.length === 1) {
            const single = wholeTargets[0]!;
            const assertions = events.length > 0
              ? events.map((e) => e.assertion)
              : parseCargoTestOutput(res.stdout, res.stderr);
            fileResults.set(single.relFile, summarizeAssertions(assertions, res.exitCode === 0 && !res.timedOut, batchDurationMs, fallbackMsg));
          } else {
            const byFile = new Map<string, QaAssertionResult[]>();
            for (const t of wholeTargets) byFile.set(t.relFile, []);
            for (const evt of events) {
              const hits = wholeTargets.filter((t) =>
                (t.targetKind === "test" && evt.binaryTarget === t.testTargetName)
                || (t.targetKind === "bin" && evt.binaryTarget === "bin/" + t.testTargetName)
                || (t.targetKind === "lib" && evt.binaryTarget === "lib"),
              );
              for (const hit of hits) byFile.get(hit.relFile)!.push(evt.assertion);
            }
            for (const t of wholeTargets) {
              const assertions = byFile.get(t.relFile) ?? [];
              const filePassed = !res.timedOut && (assertions.length > 0
                ? assertions.every((a) => a.status !== "failed")
                : res.exitCode === 0);
              const fileDur = assertions.reduce((sum, a) => sum + a.durationMs, 0) || batchDurationMs;
              fileResults.set(t.relFile, summarizeAssertions(assertions, filePassed, fileDur, fallbackMsg));
            }
          }
        }

        for (const target of surgicalTargets) {
          const targetArgs = buildCargoTargetArgs([target]);
          const fileStart = performance.now();
          const args = [
            "nextest",
            "run",
            "--message-format",
            "libtest-json-plus",
            "--no-fail-fast",
            ...pkgArgs,
            ...targetArgs,
            "--",
            ...(target.surgicalFns ?? []),
          ];
          const res = await withCargoLock(req.ownerDir, () =>
            spawnSafe(cargoBin, args, req.ownerDir, { ...cargoPathEnv, NEXTEST_EXPERIMENTAL_LIBTEST_JSON: "1" }, limits));
          const fileDurationMs = Math.round(performance.now() - fileStart);
          recordSpawn(acc, res);
          let assertions = parseCargoNextestJson(res.stdout);
          if (assertions.length === 0) assertions = parseCargoTestOutput(res.stdout, res.stderr);
          const fallbackMsg = res.timedOut ? `cargo nextest timed out after ${limits.timeoutMs}ms` : `${res.stderr}\n${res.stdout}`.trim().slice(-2000);
          fileResults.set(target.relFile, summarizeAssertions(assertions, res.exitCode === 0 && !res.timedOut, fileDurationMs, fallbackMsg));
        }
        continue;
      }

      const concreteTargets = pkgTargets.filter((t) => t.targetKind !== "all");
      const genericTargets = pkgTargets.filter((t) => t.targetKind === "all");

      if (concreteTargets.length > 0) {
        const targetArgs = buildCargoTargetArgs(concreteTargets);
        const buildStart = performance.now();
        const buildArgs = [
          "test",
          "--no-run",
          "--message-format=json-render-diagnostics",
          ...pkgArgs,
          ...targetArgs,
        ];
        const buildRes = await withCargoLock(req.ownerDir, () => spawnSafe(cargoBin, buildArgs, req.ownerDir, cargoPathEnv, limits));
        const buildDurationMs = Math.round(performance.now() - buildStart);
        if (buildRes.timedOut) acc.anyTimedOut = true;
        if (buildRes.stderr) acc.stderr.push(buildRes.stderr);

        if (buildRes.exitCode !== 0 || buildRes.timedOut) {
          acc.overallExit = buildRes.exitCode;
          const compileMsg = buildRes.timedOut ? `cargo test --no-run timed out after ${limits.timeoutMs}ms` : `${buildRes.stderr}\n${buildRes.stdout}`.trim().slice(-2000);
          for (const target of concreteTargets) {
            fileResults.set(target.relFile, summarizeAssertions([], false, buildDurationMs, compileMsg));
          }
        } else {
          const artifacts = parseCargoArtifactExecutables(buildRes.stdout);
          const matched: Array<{ readonly target: CargoFileTarget; readonly executable: string }> = [];
          const unmatched: CargoFileTarget[] = [];
          for (const target of concreteTargets) {
            const art = matchCompiledArtifact(target, artifacts);
            if (art && isExecutableFile(art.executable)) {
              matched.push({ target, executable: art.executable });
            } else {
              unmatched.push(target);
            }
          }

          const runResults = await Promise.all(
            matched.map(async ({ target, executable }) => {
              const fileStart = performance.now();
              const binArgs = cargoTestFilters(target);
              const res = await spawnSafe(executable, binArgs, target.crateDir, {
                ...cargoPathEnv,
                CARGO_MANIFEST_DIR: target.crateDir,
              }, limits);
              const fileDurationMs = Math.round(performance.now() - fileStart);
              return { target, res, fileDurationMs };
            }),
          );

          for (const { target, res, fileDurationMs } of runResults) {
            recordSpawn(acc, res);
            const assertions = parseCargoTestOutput(res.stdout, res.stderr);
            const fallbackMsg = res.timedOut ? `cargo test binary timed out after ${limits.timeoutMs}ms` : `${res.stderr}\n${res.stdout}`.trim().slice(-2000);
            fileResults.set(target.relFile, summarizeAssertions(assertions, res.exitCode === 0 && !res.timedOut, fileDurationMs, fallbackMsg));
          }

          for (const target of unmatched) {
            await runSingleFallback(target, pkgArgs);
          }
        }
      }

      for (const target of genericTargets) {
        await runSingleFallback(target, pkgArgs);
      }
    }

    return finalizeAccBatchOutcome("cargo", acc, started, fileResults);
  },
};

// ---------------------------------------------------------------------------
// 3. Pytest Runner (uv run pytest / .venv/bin/pytest / pytest + --junitxml)
// ---------------------------------------------------------------------------

function resolvePytestInvocation(root: string, ownerDir: string): { bin: string; prefixArgs: string[] } | undefined {
  const venvRel = process.platform === "win32"
    ? path.join(".venv", "Scripts", "pytest.exe")
    : path.join(".venv", "bin", "pytest");
  const venvCandidates = [
    path.join(ownerDir, venvRel),
    path.join(root, venvRel),
  ];
  for (const candidate of venvCandidates) {
    if (isExecutableFile(candidate)) return { bin: candidate, prefixArgs: [] };
  }
  const uvBin = onPath("uv");
  const hasUvEnv =
    fs.existsSync(path.join(ownerDir, ".venv"))
    || fs.existsSync(path.join(ownerDir, "uv.lock"))
    || fs.existsSync(path.join(root, ".venv"))
    || fs.existsSync(path.join(root, "uv.lock"));
  if (uvBin && hasUvEnv) {
    return { bin: uvBin, prefixArgs: ["run", "pytest"] };
  }
  const sysPytest = onPath("pytest");
  if (sysPytest) return { bin: sysPytest, prefixArgs: [] };
  if (uvBin) return { bin: uvBin, prefixArgs: ["run", "pytest"] };
  return undefined;
}

function mapPytestCaseToRelFile(
  tc: ParsedJunitTestCase,
  ownerRelFiles: readonly { relFile: string; localRel: string }[],
): string | undefined {
  if (tc.file) {
    const norm = tc.file.replaceAll("\\", "/").replace(/^\.\//, "");
    const exact = ownerRelFiles.find((f) => f.localRel === norm || f.relFile === norm || norm.endsWith(`/${f.localRel}`));
    if (exact) return exact.relFile;
  }
  if (tc.classname) {
    const classParts = tc.classname.split(".");
    for (let len = classParts.length; len >= 1; len--) {
      const candidatePath = `${classParts.slice(0, len).join("/")}.py`;
      const hit = ownerRelFiles.find((f) => f.localRel === candidatePath || f.localRel.endsWith(`/${candidatePath}`));
      if (hit) return hit.relFile;
    }
  }
  return ownerRelFiles.length === 1 ? ownerRelFiles[0]!.relFile : undefined;
}

function initBatchState(): {
  started: number;
  fileResults: Map<string, QaFileOutcome>;
  allStdout: string[];
  allStderr: string[];
  overallExit: number;
} {
  return {
    started: performance.now(),
    fileResults: new Map<string, QaFileOutcome>(),
    allStdout: [],
    allStderr: [],
    overallExit: 0,
  };
}

export function buildQaPytestEnv(ownerDir: string, reportDir = cacheDirectory(ownerDir)): Record<string, string> {
  const pycacheDir = path.join(reportDir, "pycache");
  return {
    PYTHONPATH: buildPytestPythonPath(ownerDir),
    PYTHONPYCACHEPREFIX: pycacheDir,
  };
}

function resolvePythonSurgicalNodeIds(
  absFile: string,
  localRel: string,
  stories: readonly QaStory[],
  specDir: string,
): string[] | undefined {
  const tests = resolvePolyglotStoryTests(absFile, "pytest", stories, specDir);
  if (!tests || !stories.every((story) => tests.has(story.id))) return undefined;
  const selected = new Set([...tests.values()].flat());
  return [...selected].map((fn) => `${localRel}::${fn}`);
}

function pytestCaseName(file: string, tc: ParsedJunitTestCase): string {
  const parts = tc.classname.split(".");
  const moduleIndex = parts.lastIndexOf(path.basename(file, ".py"));
  const classes = moduleIndex < 0 ? [] : parts.slice(moduleIndex + 1);
  return [...classes, tc.name].join("::");
}

const PYTEST_SELECTION = String.raw`
import json, os
from pathlib import Path

base = Path.cwd()
cases = []
passed = set()

def record(item, outcome):
    file = os.path.relpath(item.path, base).replace(os.sep, "/")
    cases.append((file, item.nodeid.partition("::")[2], outcome))

def pytest_deselected(items):
    for item in items:
        record(item, "dropped")

def pytest_runtest_logreport(report):
    if report.when == "call" and report.passed:
        passed.add(report.nodeid)

def pytest_sessionfinish(session):
    for item in session.items:
        if item.nodeid in passed:
            record(item, "passed")
    Path(__file__).with_suffix(f".{os.getpid()}.json").write_text(json.dumps(cases), encoding="utf-8")
`;

function pytestSelection(dir: string, plugin: string, successful: boolean) {
  const reports = fs.readdirSync(dir).filter((name) => name.startsWith(plugin + ".") && name.endsWith(".json"));
  if (!reports.length && successful) throw new Error("pytest did not report which tests it selected");
  const dropped = new Map<string, Set<string>>();
  const passed = new Map<string, Set<string>>();
  for (const report of reports) {
    const rows: unknown = JSON.parse(fs.readFileSync(path.join(dir, report), "utf8"));
    if (!Array.isArray(rows)) throw new Error("Invalid pytest selection report");
    for (const row of rows) {
      if (!Array.isArray(row) || typeof row[0] !== "string" || typeof row[1] !== "string" || (row[2] !== "passed" && row[2] !== "dropped")) {
        throw new Error("Invalid pytest selection report");
      }
      const outcomes = row[2] === "passed" ? passed : dropped;
      const cases = outcomes.get(row[0]) ?? new Set<string>();
      cases.add(row[1]);
      outcomes.set(row[0], cases);
    }
  }
  return { passed, dropped };
}

export const pytestRunner: QaRunner = {
  id: "pytest",
  matchesFile(relFile: string, ownerLang?: TargetLang): boolean {
    if (relFile.endsWith(".py")) return true;
    return ownerLang === "python";
  },
  async runBatch(req: QaBatchRequest): Promise<QaBatchOutcome> {
    for (const relFile of req.testFiles) assertPathWithinRoot(req.root, relFile);
    const inv = resolvePytestInvocation(req.root, req.ownerDir);
    if (!inv) {
      return missingToolOutcome(
        "pytest",
        "pytest/uv not found on PATH",
        "Install pytest or uv (e.g. `uv sync` or `pip install pytest`) before running Python QA tests.",
      );
    }

    const { started, fileResults, allStdout, allStderr } = initBatchState();
    const limits = qaSpawnLimits();
    const acc: SpawnAccumulator = { overallExit: 0, anyTimedOut: false, stdout: allStdout, stderr: allStderr };

    const ownerRelFiles = req.testFiles.map((relFile) => ({
      relFile,
      localRel: ownerRelativePath(relFile, req.ownerRelPrefix),
    }));
    const targets: string[] = [];
    for (const { relFile, localRel } of ownerRelFiles) {
      const nodeIds = resolvePythonSurgicalNodeIds(
        path.join(req.root, relFile),
        localRel,
        req.storiesByFile.get(relFile) ?? [],
        req.specDir,
      );
      if (nodeIds?.length) targets.push(...nodeIds);
      else targets.push(localRel);
    }

    const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-qa-pytest-"));
    const reportFile = path.join(reportDir, "junit.xml");
    try {
      const plugin = "vibestack_qa_" + path.basename(reportDir).slice(-6);
      fs.writeFileSync(path.join(reportDir, plugin + ".py"), PYTEST_SELECTION);
      const args = [
        ...inv.prefixArgs,
        "-p", plugin,
        `--junitxml=${reportFile}`,
        "--",
        ...targets,
      ];
      const groupStart = performance.now();
      const pytestEnv = buildQaPytestEnv(req.ownerDir, reportDir);
      pytestEnv.PYTHONPATH = reportDir + path.delimiter + pytestEnv.PYTHONPATH;
      fs.mkdirSync(pytestEnv.PYTHONPYCACHEPREFIX!, { recursive: true });
      const res = await spawnSafe(inv.bin, args, req.ownerDir, pytestEnv, limits);
      const groupDur = Math.round(performance.now() - groupStart);
      recordSpawn(acc, res);

      const assertionsByFile = new Map<string, QaAssertionResult[]>();
      const { dropped, passed } = pytestSelection(reportDir, plugin, res.exitCode === 0 && !res.timedOut);
      for (const { relFile, localRel } of ownerRelFiles) {
        const list: QaAssertionResult[] = [];
        for (const name of dropped.get(localRel) ?? []) {
          list.push({
            fullName: relFile + "::" + name, title: name, pytestName: name.split("[", 1)[0]!,
            status: "failed", durationMs: 0,
            failureMessages: ["pytest deselected " + name + ". Remove filters from PYTEST_ADDOPTS or pytest configuration and rerun the story."],
          });
        }
        assertionsByFile.set(relFile, list);
      }

      if (fs.existsSync(reportFile)) {
        const xml = fs.readFileSync(reportFile, "utf8");
        for (const tc of parseJunitXml(xml)) {
          const mapped = mapPytestCaseToRelFile(tc, ownerRelFiles);
          if (!mapped) continue;
          const name = pytestCaseName(mapped, tc);
          const unconfirmed = tc.status === "passed" && !passed.get(ownerRelativePath(mapped, req.ownerRelPrefix))?.has(name);
          assertionsByFile.get(mapped)!.push({
            fullName: tc.classname ? `${tc.classname}::${tc.name}` : tc.name,
            title: tc.name,
            pytestName: name.split("[", 1)[0]!,
            status: unconfirmed ? "failed" : tc.status,
            durationMs: tc.durationMs,
            failureMessages: unconfirmed
              ? [`pytest did not confirm a passing call for ${name}. Remove --setup-only or --setup-plan from PYTEST_ADDOPTS or pytest configuration and rerun the story.`]
              : tc.failureMessages,
          });
        }
      }

      const fallbackMsg = res.timedOut
        ? `pytest batch timed out after ${limits.timeoutMs}ms`
        : `${res.stderr}\n${res.stdout}`.trim().slice(-2000);
      for (const f of req.testFiles) {
        const list = assertionsByFile.get(f) ?? [];
        if (list.length > 0 || res.exitCode !== 0 || res.timedOut) {
          const outcome = summarizeAssertions(list, res.exitCode === 0 && !res.timedOut, groupDur, fallbackMsg);
          if (!outcome.passed && acc.overallExit === 0) acc.overallExit = 1;
          fileResults.set(f, outcome);
        }
      }
    } finally {
      fs.rmSync(reportDir, { recursive: true, force: true });
    }

    return finalizeAccBatchOutcome("pytest", acc, started, fileResults);
  },
};

// ---------------------------------------------------------------------------
// 4. Foundry Runner (`forge test --json`)
// ---------------------------------------------------------------------------

interface FoundryDurationObj {
  secs?: number;
  nanos?: number;
}

interface FoundryTestCaseJson {
  status?: string;
  reason?: string | null;
  duration?: FoundryDurationObj | string | number;
  decoded_logs?: string[];
}

interface FoundryContractResultJson {
  duration?: FoundryDurationObj | string | number;
  test_results?: Record<string, FoundryTestCaseJson>;
}

function parseFoundryDurationMs(raw: FoundryDurationObj | string | number | undefined): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, Math.round(raw));
  if (raw && typeof raw === "object") {
    const secs = typeof raw.secs === "number" ? raw.secs : 0;
    const nanos = typeof raw.nanos === "number" ? raw.nanos : 0;
    return Math.max(0, Math.round(secs * 1000 + nanos / 1_000_000));
  }
  if (typeof raw === "string") {
    const m = /^([0-9.]+)\s*(ns|µs|us|ms|s)$/i.exec(raw.trim());
    if (m) {
      const val = Number.parseFloat(m[1]!);
      const unit = m[2]!.toLowerCase();
      if (unit === "s") return Math.round(val * 1000);
      if (unit === "ms") return Math.round(val);
      if (unit === "us" || unit === "µs") return Math.round(val / 1000);
      if (unit === "ns") return Math.round(val / 1_000_000);
    }
  }
  return 0;
}

/** Parse `forge test --json` output into per-contract-path QA outcomes. */
export function parseFoundryTestJson(stdout: string): Map<string, QaFileOutcome> {
  const trimmed = stdout.trim();
  let jsonText: string | undefined;
  if (trimmed.startsWith("{")) {
    jsonText = trimmed;
  } else {
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i]!.trim().startsWith("{")) {
        jsonText = lines.slice(i).join("\n").trim();
        break;
      }
    }
  }
  const out = new Map<string, QaFileOutcome>();
  if (!jsonText) return out;

  let parsed: Record<string, FoundryContractResultJson>;
  try {
    parsed = JSON.parse(jsonText) as Record<string, FoundryContractResultJson>;
  } catch {
    return out;
  }

  const byFile = new Map<string, { assertions: QaAssertionResult[]; durationMs: number }>();
  for (const [contractKey, contractRes] of Object.entries(parsed)) {
    if (!contractRes || typeof contractRes !== "object" || !contractRes.test_results) continue;
    const colon = contractKey.lastIndexOf(":");
    const rawFile = (colon > 0 ? contractKey.slice(0, colon) : contractKey).replaceAll("\\", "/").replace(/^\.\//, "");
    const contractName = colon > 0 ? contractKey.slice(colon + 1) : contractKey;
    const bucket = byFile.get(rawFile) ?? { assertions: [], durationMs: 0 };
    bucket.durationMs += parseFoundryDurationMs(contractRes.duration);

    for (const [testSig, tc] of Object.entries(contractRes.test_results)) {
      const rawStatus = (tc.status ?? "").toLowerCase();
      const status: "passed" | "failed" | "skipped" =
        rawStatus === "success" ? "passed" : rawStatus === "skipped" ? "skipped" : "failed";
      const dur = parseFoundryDurationMs(tc.duration);
      const failureMessages: string[] = [];
      if (status === "failed") {
        const parts: string[] = [];
        if (tc.reason) parts.push(tc.reason);
        if (tc.decoded_logs?.length) parts.push(tc.decoded_logs.join("\n"));
        failureMessages.push(parts.join("\n") || `${contractName}::${testSig} failed`);
      }
      bucket.assertions.push({
        fullName: `${contractName}::${testSig}`,
        title: testSig,
        status,
        durationMs: dur,
        failureMessages,
      });
    }
    byFile.set(rawFile, bucket);
  }

  for (const [file, bucket] of byFile) {
    out.set(file, summarizeAssertions(bucket.assertions, true, bucket.durationMs));
  }
  return out;
}

function resolveSoliditySurgicalFunctions(absFile: string, stories: readonly QaStory[], specDir: string): string[] | undefined {
  return extractLineRegexTestNames(
    absFile,
    stories,
    specDir,
    /^\s*function\s+((?:test|invariant)[A-Za-z0-9_]*)\s*\(/,
    (t) => !t || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"),
  );
}

export const foundryRunner: QaRunner = {
  id: "foundry",
  matchesFile(relFile: string, ownerLang?: TargetLang): boolean {
    if (relFile.endsWith(".t.sol")) return true;
    return ownerLang === "solidity";
  },
  async runBatch(req: QaBatchRequest): Promise<QaBatchOutcome> {
    for (const relFile of req.testFiles) assertPathWithinRoot(req.root, relFile);
    const forgeBin = findToolchainBin("forge", [path.join(os.homedir(), ".foundry", "bin")]);
    if (!forgeBin) {
      return missingToolOutcome(
        "foundry",
        "forge binary not found on PATH or in ~/.foundry/bin",
        "Install Foundry (forge) via foundryup before running Solidity QA tests.",
      );
    }
    const forgePathEnv = envWithPrependedPath(forgeBin);

    const { started, fileResults, allStdout, allStderr } = initBatchState();
    const limits = qaSpawnLimits();
    const acc: SpawnAccumulator = { overallExit: 0, anyTimedOut: false, stdout: allStdout, stderr: allStderr };

    const wholeFiles: { relFile: string; localRel: string }[] = [];
    const surgicalFiles: { relFile: string; localRel: string; fns: string[] }[] = [];
    for (const relFile of req.testFiles) {
      const localRel = ownerRelativePath(relFile, req.ownerRelPrefix);
      const fns = resolveSoliditySurgicalFunctions(
        path.join(req.root, relFile),
        req.storiesByFile.get(relFile) ?? [],
        req.specDir,
      );
      if (fns?.length) surgicalFiles.push({ relFile, localRel, fns });
      else wholeFiles.push({ relFile, localRel });
    }

    if (wholeFiles.length > 0) {
      const pathPattern = wholeFiles.length === 1
        ? wholeFiles[0]!.localRel
        : `^(?:${wholeFiles.map((f) => f.localRel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`;
      const args = ["test", "--json", "--match-path", pathPattern];
      const batchStart = performance.now();
      const res = await spawnSafe(forgeBin, args, req.ownerDir, forgePathEnv, limits);
      const batchDur = Math.round(performance.now() - batchStart);
      recordSpawn(acc, res);
      const parsed = parseFoundryTestJson(res.stdout);
      for (const { relFile, localRel } of wholeFiles) {
        recordFoundryFileResult(parsed, relFile, localRel, res, batchDur, limits.timeoutMs, fileResults);
      }
    }

    for (const { relFile, localRel, fns } of surgicalFiles) {
      const args = [
        "test",
        "--json",
        "--match-path",
        localRel,
        "--match-test",
        `^(?:${fns.join("|")})$`,
      ];
      const fileStart = performance.now();
      const res = await spawnSafe(forgeBin, args, req.ownerDir, forgePathEnv, limits);
      const fileDur = Math.round(performance.now() - fileStart);
      recordSpawn(acc, res);
      const parsed = parseFoundryTestJson(res.stdout);
      recordFoundryFileResult(parsed, relFile, localRel, res, fileDur, limits.timeoutMs, fileResults);
    }

    return finalizeAccBatchOutcome("foundry", acc, started, fileResults);
  },
};

// ---------------------------------------------------------------------------
// 5. Swift Runner (`swift test --xunit-output`)
// ---------------------------------------------------------------------------

const isCStyleAnnotationSkippable = (t: string): boolean =>
  !t || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("@");

function resolveSwiftSurgicalFilters(absFile: string, stories: readonly QaStory[], specDir: string): string[] | undefined {
  return extractCitedTestNames(absFile, stories, specDir, {
    allTests: (lines) => {
      const map = new Map<number, string>();
      let currentClass = "";
      for (let i = 0; i < lines.length; i++) {
        const clsMatch = /^\s*(?:public\s+|internal\s+|final\s+)*class\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(lines[i]!);
        if (clsMatch) currentClass = clsMatch[1]!;
        const fnMatch = /^\s*(?:override\s+)?func\s+(test[A-Za-z0-9_]*)\s*\(/.exec(lines[i]!);
        if (fnMatch) {
          map.set(i + 1, currentClass ? `${currentClass}.${fnMatch[1]!}` : fnMatch[1]!);
        }
      }
      return map;
    },
    isSkippableBetween: isCStyleAnnotationSkippable,
    validateName: (n) => SAFE_SWIFT_FILTER_RE.test(n),
  });
}

function mapClassTestToRelFile(
  classname: string,
  testFiles: readonly string[],
  classToFile?: ReadonlyMap<string, string>,
): string | undefined {
  const simpleClass = classname.split(".").at(-1) ?? classname;
  if (simpleClass) {
    const byDecl = classToFile?.get(simpleClass);
    if (byDecl) return byDecl;
    const exact = testFiles.find((f) => path.basename(f, path.extname(f)) === simpleClass);
    if (exact) return exact;
  }
  return testFiles.length === 1 ? testFiles[0] : undefined;
}

export const swiftRunner: QaRunner = {
  id: "swift",
  matchesFile(relFile: string, ownerLang?: TargetLang): boolean {
    if (/Tests?\.swift$/.test(relFile)) return true;
    return ownerLang === "swift";
  },
  async runBatch(req: QaBatchRequest): Promise<QaBatchOutcome> {
    for (const relFile of req.testFiles) assertPathWithinRoot(req.root, relFile);
    const swiftBin = onPath("swift");
    if (!swiftBin) {
      return missingToolOutcome(
        "swift",
        "swift binary not found on PATH",
        "Install Swift toolchain before running Swift QA tests.",
      );
    }

    const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-qa-swift-"));
    const reportFile = path.join(reportDir, "xunit.xml");
    const started = performance.now();

    try {
      const filters: string[] = [];
      let allSurgical = true;
      for (const relFile of req.testFiles) {
        const fns = resolveSwiftSurgicalFilters(
          path.join(req.root, relFile),
          req.storiesByFile.get(relFile) ?? [],
          req.specDir,
        );
        if (fns?.length) filters.push(...fns);
        else allSurgical = false;
      }

      const swiftFilter = allSurgical ? buildSwiftTestFilter(filters) : undefined;
      const args = [
        "test",
        "--xunit-output",
        reportFile,
        ...(swiftFilter ? ["--filter", swiftFilter] : []),
      ];
      return await runClassJunitRunner("swift", swiftBin, args, req, started, () =>
        fs.existsSync(reportFile) ? [fs.readFileSync(reportFile, "utf8")] : []);
    } finally {
      fs.rmSync(reportDir, { recursive: true, force: true });
    }
  },
};

// ---------------------------------------------------------------------------
// 6. Gradle Runner (`./gradlew test --tests <fqcn>`)
// ---------------------------------------------------------------------------

function resolveGradleTestFilters(absFile: string, stories: readonly QaStory[], specDir: string): string[] {
  let text: string;
  try { text = fs.readFileSync(absFile, "utf8"); } catch { return []; }
  const pkgMatch = /^\s*package\s+([A-Za-z_][A-Za-z0-9_.]*)/m.exec(text);
  const pkgPrefix = pkgMatch ? `${pkgMatch[1]!}.` : "";
  const clsMatch = /^\s*(?:public\s+|internal\s+|open\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)\b/m.exec(text);
  const fqcn = clsMatch ? `${pkgPrefix}${clsMatch[1]!}` : "";

  const surgical = extractCitedTestNames(absFile, stories, specDir, {
    allTests: (lines) => {
      const map = new Map<number, string>();
      for (const fn of scanKotlinTestFns(lines)) {
        map.set(fn.lineIdx + 1, fqcn ? `${fqcn}.${fn.name}` : fn.name);
      }
      return map;
    },
    isSkippableBetween: isCStyleAnnotationSkippable,
    validateName: (n) => SAFE_GRADLE_FILTER_RE.test(n),
  });

  if (surgical?.length) return surgical;
  return fqcn && SAFE_GRADLE_FILTER_RE.test(fqcn) ? [fqcn] : [];
}

export function gradleProjectPrefix(root: string, file: string, fallback: string): string {
  assertPathWithinRoot(root, file);
  for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) {
    if (["settings.gradle", "settings.gradle.kts"].some((name) => fs.existsSync(path.join(root, dir, name)))) return dir + "/";
  }
  return fallback;
}

export function gradleTestTasks(req: QaBatchRequest): { args: string[]; reports: Set<string> } {
  const tasks = new Map<string, Set<string>>();
  const reports = new Set<string>();
  for (const file of req.testFiles) {
    const abs = assertPathWithinRoot(req.root, file);
    const local = path.relative(fs.realpathSync(req.ownerDir), abs).replaceAll("\\", "/");
    if (local.startsWith("..") || path.isAbsolute(local)) throw new Error("Test outside Gradle project: " + file);
    const module = /^(?:(.+)\/)?src\/test\//.exec(local)?.[1] ?? "";
    const dir = path.join(req.ownerDir, module);
    const android = ["build.gradle.kts", "build.gradle"].some((name) => {
      const build = path.join(dir, name);
      return fs.existsSync(build) && /["']com\.android\.(?:application|library)["']/.test(fs.readFileSync(build, "utf8"));
    });
    const name = android ? "testDebugUnitTest" : "test";
    const task = module ? ":" + module.replaceAll("/", ":") + ":" + name : name;
    const filters = tasks.get(task) ?? new Set<string>();
    for (const filter of resolveGradleTestFilters(abs, req.storiesByFile.get(file) ?? [], req.specDir)) filters.add(filter);
    tasks.set(task, filters);
    reports.add(path.join(dir, "build", "test-results", name));
  }
  const args = [...tasks].flatMap(([task, filters]) => [task, "--rerun", ...[...filters].flatMap((name) => ["--tests", name])]);
  return { args, reports };
}

function findGradleJunitXmlFiles(dirsToCheck: Set<string>): string[] {
  const xmlFiles: string[] = [];
  for (const dir of dirsToCheck) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && /^TEST-.*\.xml$/.test(entry.name)) {
          xmlFiles.push(path.join(dir, entry.name));
        }
      }
    } catch { /* ignore */ }
  }
  return xmlFiles.sort();
}

export const gradleRunner: QaRunner = {
  id: "gradle",
  matchesFile(relFile: string, ownerLang?: TargetLang): boolean {
    if (/Tests?\.(?:kt|java)$/.test(relFile)) return true;
    return ownerLang === "kotlin";
  },
  async runBatch(req: QaBatchRequest): Promise<QaBatchOutcome> {
    for (const relFile of req.testFiles) assertPathWithinRoot(req.root, relFile);
    if (req.testFiles.some((file) => file.includes("/src/androidTest/"))) {
      return missingToolOutcome(
        "gradle",
        "Android instrumentation needs a connected device and a consuming Android host.",
        "Run the connectedAndroidTest task on a device from the Android host. JVM unit tests cannot verify instrumentation journeys.",
      );
    }
    const gradlew = resolveSafeGradlewPath(req.root, req.ownerDir);
    const gradleBin = gradlew ?? onPath("gradle");
    if (!gradleBin) {
      return missingToolOutcome(
        "gradle",
        `gradlew not found in ${req.ownerDir} and gradle not found on PATH`,
        "Ensure an executable ./gradlew wrapper exists inside the Gradle project directory or install gradle on PATH.",
      );
    }

    const { args, reports } = gradleTestTasks(req);
    const before = new Map(findGradleJunitXmlFiles(reports).map((file) => [file, fs.statSync(file, { bigint: true }).ctimeNs]));
    const started = performance.now();
    args.push("--continue");
    return await runClassJunitRunner("gradle", gradleBin, args, req, started, () => {
      const xmls: string[] = [];
      for (const xmlPath of findGradleJunitXmlFiles(reports)) {
        if (before.has(xmlPath) && before.get(xmlPath) === fs.statSync(xmlPath, { bigint: true }).ctimeNs) continue;
        try { xmls.push(fs.readFileSync(xmlPath, "utf8")); } catch { continue; }
      }
      return xmls;
    });
  },
};

// ---------------------------------------------------------------------------
// Runner Registry & Selection
// ---------------------------------------------------------------------------

export const QA_RUNNERS: readonly QaRunner[] = [
  cargoRunner,
  pytestRunner,
  foundryRunner,
  swiftRunner,
  gradleRunner,
  vitestRunner,
];

export function selectQaRunner(relFile: string, ownerLang?: TargetLang): QaRunner {
  const normalized = relFile.replaceAll("\\", "/");
  for (const runner of QA_RUNNERS) {
    if (runner.matchesFile(normalized, undefined)) return runner;
  }
  if (ownerLang) {
    for (const runner of QA_RUNNERS) {
      if (runner.matchesFile(normalized, ownerLang)) return runner;
    }
  }
  return vitestRunner;
}
