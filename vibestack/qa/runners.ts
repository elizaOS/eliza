import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TargetLang } from "../config.ts";
import { heading } from "../parse.ts";
import { findBin, onPath } from "../run.ts";
import { fileCitations, scanPythonTestDefs } from "../util.ts";
import type { QaStory } from "./stories.ts";

export type QaRunnerId = "vitest" | "cargo" | "pytest" | "foundry" | "swift" | "gradle";

export interface QaAssertionResult {
  readonly fullName: string;
  readonly title: string;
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

export interface ParsedJunitTestCase {
  readonly classname: string;
  readonly name: string;
  readonly file?: string;
  readonly status: "passed" | "failed" | "skipped";
  readonly durationMs: number;
  readonly failureMessages: readonly string[];
}

const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_TARGET_NAME_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_SWIFT_FILTER_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/;
const SAFE_GRADLE_FILTER_RE = /^[A-Za-z_][A-Za-z0-9_.*$]*$/;
const MISSING_PREBUILD_ERROR_RE = /(?:Cannot find module|Failed to resolve import|ERR_MODULE_NOT_FOUND|ENOENT|Could not resolve)[^\n]*(?:(?:^|[/'"`\s])(?:gen|generated|dist\/test-web|dist)\/|theme\.css)/i;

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
      return "Remediation: generated or built artifacts appear missing (e.g. gen/, generated/, dist/). Run `pnpm gen` or `pnpm build` before `vibestack qa run`.";
    }
  }
  return undefined;
}

const MAX_VITEST_OUTPUT_CHARS = 64 * 1024;
const DEFAULT_VITEST_TIMEOUT_MS = 300_000;
const SIGKILL_GRACE_MS = 5_000;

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

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function parseXmlAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of rawAttrs.matchAll(attrRe)) {
    const key = match[1]!;
    const val = match[2] ?? match[3] ?? "";
    attrs[key] = decodeXmlEntities(val);
  }
  return attrs;
}

/** Zero-dependency JUnit / xUnit XML parser shared by pytest, Swift, and Gradle QA runners. */
export function parseJunitXml(xml: string): ParsedJunitTestCase[] {
  const cases: ParsedJunitTestCase[] = [];
  const testcaseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;

  for (const match of xml.matchAll(testcaseRe)) {
    const attrs = parseXmlAttributes(match[1] ?? "");
    const body = match[2] ?? "";
    const classname = attrs.classname ?? "";
    const name = attrs.name ?? "test";
    const file = attrs.file;
    const rawTime = attrs.time ? Number.parseFloat(attrs.time) : 0;
    const durationMs = Number.isFinite(rawTime) && rawTime >= 0 ? Math.round(rawTime * 1000) : 0;

    const failureMessages: string[] = [];
    let status: "passed" | "failed" | "skipped" = "passed";

    const failRe = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g;
    for (const fMatch of body.matchAll(failRe)) {
      status = "failed";
      const fAttrs = parseXmlAttributes(fMatch[2] ?? "");
      const msg = (fAttrs.message ?? "").trim();
      const inner = decodeXmlEntities((fMatch[3] ?? "").trim()).trim();
      const combined = [msg, inner].filter(Boolean).join("\n");
      if (combined) failureMessages.push(combined);
      else failureMessages.push(`${classname ? `${classname}.` : ""}${name} failed`);
    }

    if (status !== "failed" && /<skipped\b/.test(body)) {
      status = "skipped";
    }

    cases.push({
      classname,
      name,
      ...(file ? { file } : {}),
      status,
      durationMs,
      failureMessages,
    });
  }

  return cases;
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

export function matchAssertionToTestName(assertion: QaAssertionResult, testName: string): boolean {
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

function findSpanBraceEnd(lines: readonly string[], startIdx: number): number {
  let depth = 0;
  let opened = false;
  for (let i = startIdx; i < lines.length; i += 1) {
    for (const ch of lines[i]!) {
      if (ch === "{") { depth += 1; opened = true; }
      else if (ch === "}") {
        depth -= 1;
        if (opened && depth <= 0) return i + 1;
      }
    }
  }
  return lines.length;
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
  if (runnerId === "cargo") {
    let sawTestAttr = false;
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      if (/^#\[(?:\s*[A-Za-z0-9_]+::)*test\b/.test(trimmed)) { sawTestAttr = true; continue; }
      if (sawTestAttr) {
        const m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
        if (m) {
          spans.push({ name: m[1]!, startLine: i + 1, endLine: findSpanBraceEnd(lines, i) });
          sawTestAttr = false;
          continue;
        }
        if (trimmed && !trimmed.startsWith("#[") && !trimmed.startsWith("//")) sawTestAttr = false;
      }
    }
    return { spans, isSkippable: (t) => !t || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("#[") };
  }
  if (runnerId === "pytest") {
    spans.push(...scanPythonTestDefs(lines));
    return { spans, isSkippable: (t) => !t || t.startsWith("#") || t.startsWith("@") };
  }
  if (runnerId === "foundry") {
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^\s*function\s+((?:test|invariant)[A-Za-z0-9_]*)\s*\(/.exec(lines[i]!);
      if (m) spans.push({ name: m[1]!, startLine: i + 1, endLine: findSpanBraceEnd(lines, i) });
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
          endLine: findSpanBraceEnd(lines, i),
        });
      }
    }
    return { spans, isSkippable: isCStyleAnnotationSkippable };
  }
  if (runnerId === "gradle") {
    for (const fn of scanKotlinTestFns(lines)) {
      spans.push({ name: fn.name, startLine: fn.lineIdx + 1, endLine: findSpanBraceEnd(lines, fn.lineIdx) });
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
  const { spans, isSkippable } = parsePolyglotTestSpans(lines, runnerId);
  if (spans.length === 0) return undefined;

  const linesByStory = storyCitationLines(absFile, text, selectedStories, specDir);
  if (!linesByStory) return undefined;

  const spanByStart = new Map<number, PolyglotTestSpan>(spans.map((s) => [s.startLine, s]));
  const result = new Map<string, string[]>();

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
      const detail = a.failureMessages.join("\n").trim();
      messages.push(detail ? `${a.fullName}: ${detail}` : a.fullName);
    }
  }
  const passed = !hasFailed && fallbackPassed;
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
    add(`${story.spec}\0${story.title}`, story.id);
    for (const rule of story.rules) add(`${story.spec}\0${heading(rule)}`, story.id);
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
    readonly isSkippableBetween: (trimmed: string) => boolean;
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
          if (!options.isSkippableBetween(lines[ln - 1]!.trim())) break;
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

function finalizeClassJunitBatch(
  runnerId: QaRunnerId,
  testFiles: readonly string[],
  assertionsByFile: ReadonlyMap<string, QaAssertionResult[]>,
  res: SpawnResult,
  durationMs: number,
): QaBatchOutcome {
  const fileResults = new Map<string, QaFileOutcome>();
  const fallbackMsg = `${res.stderr}\n${res.stdout}`.trim().slice(-2000);
  for (const f of testFiles) {
    const list = assertionsByFile.get(f) ?? [];
    if (list.length > 0 || res.exitCode !== 0) {
      fileResults.set(f, summarizeAssertions(list, res.exitCode === 0, durationMs, fallbackMsg));
    }
  }
  return { runnerId, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, durationMs, fileResults };
}

function appendJunitClassAssertions(
  xml: string,
  testFiles: readonly string[],
  assertionsByFile: Map<string, QaAssertionResult[]>,
): void {
  for (const tc of parseJunitXml(xml)) {
    const mapped = mapClassTestToRelFile(tc.classname, testFiles);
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
    const vitestBin = findBin("vitest", req.ownerDir) ?? findBin("vitest", req.root);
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
      "--reporter=json",
      "--outputFile",
      reportFile,
      ...pkgRelFiles,
    ];

    try {
      const configuredTimeout = Number(process.env.VIBESTACK_QA_TIMEOUT_MS);
      const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : DEFAULT_VITEST_TIMEOUT_MS;
      const result = await spawnSafe(vitestBin, args, req.ownerDir, undefined, {
        timeoutMs,
        maxOutputChars: MAX_VITEST_OUTPUT_CHARS,
      });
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
              assertions.push({ fullName, title, status, durationMs: dur, failureMessages: failures });
              if (status === "failed") {
                const details = failures.join("\n").trim();
                messages.push(details ? `${fullName}: ${details}` : fullName);
              }
            }
            const fileDurationMs =
              typeof item.startTime === "number"
              && typeof item.endTime === "number"
              && Number.isFinite(item.endTime - item.startTime)
                ? Math.max(0, Math.round(item.endTime - item.startTime))
                : Math.max(0, Math.round(assertions.reduce((sum, a) => sum + a.durationMs, 0)));
            const allSkipped = assertions.length > 0 && assertions.every((assertion) => assertion.status === "skipped");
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
  const assertions: QaAssertionResult[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let evt: Record<string, unknown>;
    try { evt = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (evt.type !== "test") continue;
    const eventKind = evt.event;
    if (eventKind !== "ok" && eventKind !== "failed" && eventKind !== "ignored") continue;
    const fullName = typeof evt.name === "string" ? evt.name : "test";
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
    assertions.push({ fullName, title, status, durationMs, failureMessages });
  }
  return assertions;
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
  const lineRe = /^test\s+([A-Za-z0-9_:$<>-]+)\s+\.\.\.\s+(ok|FAILED|ignored)\b/gm;
  for (const match of stdout.matchAll(lineRe)) {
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

function resolveRustSurgicalFunctions(absFile: string, stories: readonly QaStory[], specDir: string): string[] | undefined {
  return extractCitedTestNames(absFile, stories, specDir, {
    allTests: (lines) => {
      const map = new Map<number, string>();
      let sawTestAttr = false;
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i]!.trim();
        if (/^#\[(?:\s*[A-Za-z0-9_]+::)*test\b/.test(trimmed)) {
          sawTestAttr = true;
          continue;
        }
        if (sawTestAttr) {
          const fnMatch = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
          if (fnMatch) {
            map.set(i + 1, fnMatch[1]!);
            sawTestAttr = false;
            continue;
          }
          if (trimmed && !trimmed.startsWith("#[") && !trimmed.startsWith("//")) sawTestAttr = false;
        }
      }
      return map;
    },
    isSkippableBetween: (t) => !t || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("#["),
    validateName: (n) => SAFE_IDENT_RE.test(n),
  });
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

    const cargoPathEnv = envWithPrependedPath(cargoBin);
    const useNextest = Boolean(findToolchainBin("cargo-nextest", cargoExtraDirs));
    const started = performance.now();
    const fileResults = new Map<string, QaFileOutcome>();
    const outputs = { stdout: [] as string[], stderr: [] as string[] };
    let overallExit = 0;

    for (const relFile of req.testFiles) {
      const localRel = ownerRelativePath(relFile, req.ownerRelPrefix);
      const stories = req.storiesByFile.get(relFile) ?? [];
      const surgicalFns = resolveRustSurgicalFunctions(path.join(req.root, relFile), stories, req.specDir);

      const integrationMatch = /^(?:.*\/)?tests\/([^/]+)\.rs$/.exec(localRel);
      const targetArgs: string[] = [];
      if (integrationMatch && SAFE_TARGET_NAME_RE.test(integrationMatch[1]!)) {
        targetArgs.push("--test", integrationMatch[1]!);
      } else if (localRel.startsWith("src/")) {
        targetArgs.push("--lib");
      }

      const fileStart = performance.now();
      let res: SpawnResult;
      let assertions: QaAssertionResult[];

      if (useNextest) {
        const args = [
          "nextest",
          "run",
          "--message-format",
          "libtest-json-plus",
          "--no-fail-fast",
          ...targetArgs,
          ...(surgicalFns?.length ? ["--", ...surgicalFns] : []),
        ];
        res = await spawnSafe(cargoBin, args, req.ownerDir, { ...cargoPathEnv, NEXTEST_EXPERIMENTAL_LIBTEST_JSON: "1" });
        assertions = parseCargoNextestJson(res.stdout);
        if (assertions.length === 0) assertions = parseCargoTestOutput(res.stdout, res.stderr);
      } else {
        const args = [
          "test",
          "--no-fail-fast",
          ...targetArgs,
          ...(surgicalFns?.length ? surgicalFns : []),
          "--",
          "--nocapture",
        ];
        res = await spawnSafe(cargoBin, args, req.ownerDir, cargoPathEnv);
        assertions = parseCargoTestOutput(res.stdout, res.stderr);
      }

      const fileDurationMs = Math.round(performance.now() - fileStart);
      if (res.exitCode !== 0) overallExit = res.exitCode;
      if (res.stdout) outputs.stdout.push(res.stdout);
      if (res.stderr) outputs.stderr.push(res.stderr);

      const fallbackMsg = `${res.stderr}\n${res.stdout}`.trim().slice(-2000);
      fileResults.set(relFile, summarizeAssertions(assertions, res.exitCode === 0, fileDurationMs, fallbackMsg));
    }

    return {
      runnerId: "cargo",
      exitCode: overallExit,
      stdout: outputs.stdout.join("\n"),
      stderr: outputs.stderr.join("\n"),
      durationMs: Math.round(performance.now() - started),
      fileResults,
    };
  },
};

// ---------------------------------------------------------------------------
// 3. Pytest Runner (uv run pytest / .venv/bin/pytest / pytest + --junitxml)
// ---------------------------------------------------------------------------

function resolvePytestInvocation(root: string, ownerDir: string): { bin: string; prefixArgs: string[] } | undefined {
  const venvCandidates = [
    path.join(ownerDir, ".venv", "bin", "pytest"),
    path.join(root, ".venv", "bin", "pytest"),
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

function resolvePythonSurgicalFunctions(absFile: string, stories: readonly QaStory[], specDir: string): string[] | undefined {
  return extractLineRegexTestNames(
    absFile,
    stories,
    specDir,
    /^\s*(?:async\s+)?def\s+(test_[A-Za-z0-9_]*)\s*\(/,
    (t) => !t || t.startsWith("#") || t.startsWith("@"),
  );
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
    let overallExit = 0;

    const surgicalByFile = new Map<string, string[]>();
    for (const relFile of req.testFiles) {
      const fns = resolvePythonSurgicalFunctions(
        path.join(req.root, relFile),
        req.storiesByFile.get(relFile) ?? [],
        req.specDir,
      );
      if (fns?.length) surgicalByFile.set(relFile, fns);
    }

    const groups: Array<{ files: string[]; kExpr?: string }> = [];
    const wholeFiles: string[] = [];
    for (const relFile of req.testFiles) {
      const fns = surgicalByFile.get(relFile);
      if (fns?.length) groups.push({ files: [relFile], kExpr: fns.join(" or ") });
      else wholeFiles.push(relFile);
    }
    if (wholeFiles.length) groups.unshift({ files: wholeFiles });

    for (const group of groups) {
      const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-qa-pytest-"));
      const reportFile = path.join(reportDir, "junit.xml");
      const ownerRelFiles = group.files.map((relFile) => ({
        relFile,
        localRel: ownerRelativePath(relFile, req.ownerRelPrefix),
      }));

      try {
        const args = [
          ...inv.prefixArgs,
          `--junitxml=${reportFile}`,
          ...(group.kExpr ? ["-k", group.kExpr] : []),
          "--",
          ...ownerRelFiles.map((f) => f.localRel),
        ];
        const groupStart = performance.now();
        const res = await spawnSafe(inv.bin, args, req.ownerDir, {
          PYTHONPATH: buildPytestPythonPath(req.ownerDir),
          PYTHONDONTWRITEBYTECODE: "1",
        });
        const groupDur = Math.round(performance.now() - groupStart);
        if (res.exitCode !== 0) overallExit = res.exitCode;
        if (res.stdout) allStdout.push(res.stdout);
        if (res.stderr) allStderr.push(res.stderr);

        const assertionsByFile = new Map<string, QaAssertionResult[]>();
        for (const f of group.files) assertionsByFile.set(f, []);

        if (fs.existsSync(reportFile)) {
          const xml = fs.readFileSync(reportFile, "utf8");
          for (const tc of parseJunitXml(xml)) {
            const mapped = mapPytestCaseToRelFile(tc, ownerRelFiles);
            if (!mapped) continue;
            assertionsByFile.get(mapped)!.push({
              fullName: tc.classname ? `${tc.classname}::${tc.name}` : tc.name,
              title: tc.name,
              status: tc.status,
              durationMs: tc.durationMs,
              failureMessages: tc.failureMessages,
            });
          }
        }

        const fallbackMsg = `${res.stderr}\n${res.stdout}`.trim().slice(-2000);
        for (const f of group.files) {
          const list = assertionsByFile.get(f) ?? [];
          if (list.length > 0 || res.exitCode !== 0) {
            fileResults.set(f, summarizeAssertions(list, res.exitCode === 0, groupDur, fallbackMsg));
          }
        }
      } finally {
        fs.rmSync(reportDir, { recursive: true, force: true });
      }
    }

    return {
      runnerId: "pytest",
      exitCode: overallExit,
      stdout: allStdout.join("\n"),
      stderr: allStderr.join("\n"),
      durationMs: Math.round(performance.now() - started),
      fileResults,
    };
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
    let overallExit = 0;

    for (const relFile of req.testFiles) {
      const localRel = ownerRelativePath(relFile, req.ownerRelPrefix);
      const fns = resolveSoliditySurgicalFunctions(
        path.join(req.root, relFile),
        req.storiesByFile.get(relFile) ?? [],
        req.specDir,
      );
      const args = [
        "test",
        "--json",
        "--match-path",
        localRel,
        ...(fns?.length ? ["--match-test", `^(?:${fns.join("|")})$`] : []),
      ];

      const fileStart = performance.now();
      const res = await spawnSafe(forgeBin, args, req.ownerDir, forgePathEnv);
      const fileDur = Math.round(performance.now() - fileStart);
      if (res.exitCode !== 0) overallExit = res.exitCode;
      if (res.stdout) allStdout.push(res.stdout);
      if (res.stderr) allStderr.push(res.stderr);

      const parsed = parseFoundryTestJson(res.stdout);
      const matched = parsed.get(localRel)
        ?? parsed.get(relFile)
        ?? [...parsed.entries()].find(([k]) => k.endsWith(`/${localRel}`))?.[1];

      if (matched) {
        fileResults.set(relFile, matched);
      } else {
        const fallbackMsg = `${res.stderr}\n${res.stdout}`.trim().slice(-2000);
        fileResults.set(relFile, summarizeAssertions([], res.exitCode === 0, fileDur, fallbackMsg));
      }
    }

    return {
      runnerId: "foundry",
      exitCode: overallExit,
      stdout: allStdout.join("\n"),
      stderr: allStderr.join("\n"),
      durationMs: Math.round(performance.now() - started),
      fileResults,
    };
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

function mapClassTestToRelFile(classname: string, testFiles: readonly string[]): string | undefined {
  const simpleClass = classname.split(".").at(-1) ?? classname;
  if (simpleClass) {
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
      const res = await spawnSafe(swiftBin, args, req.ownerDir);
      const durationMs = Math.round(performance.now() - started);

      const assertionsByFile = new Map<string, QaAssertionResult[]>(req.testFiles.map((f) => [f, []]));
      if (fs.existsSync(reportFile)) {
        appendJunitClassAssertions(fs.readFileSync(reportFile, "utf8"), req.testFiles, assertionsByFile);
      }
      return finalizeClassJunitBatch("swift", req.testFiles, assertionsByFile, res, durationMs);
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

function findGradleJunitXmlFiles(ownerDir: string): string[] {
  const dirsToCheck = [path.join(ownerDir, "build", "test-results", "test")];
  try {
    for (const entry of fs.readdirSync(ownerDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "build") continue;
      dirsToCheck.push(path.join(ownerDir, entry.name, "build", "test-results", "test"));
    }
  } catch { /* ignore */ }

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
    const gradlew = resolveSafeGradlewPath(req.root, req.ownerDir);
    if (!gradlew) {
      return missingToolOutcome(
        "gradle",
        `gradlew not found in ${req.ownerDir}`,
        "Ensure an executable ./gradlew wrapper exists inside the Gradle project directory.",
      );
    }

    const testFilterArgs: string[] = [];
    for (const relFile of req.testFiles) {
      for (const target of resolveGradleTestFilters(
        path.join(req.root, relFile),
        req.storiesByFile.get(relFile) ?? [],
        req.specDir,
      )) {
        testFilterArgs.push("--tests", target);
      }
    }

    const started = performance.now();
    const args = ["test", ...testFilterArgs, "--continue"];
    const res = await spawnSafe(gradlew, args, req.ownerDir);
    const durationMs = Math.round(performance.now() - started);

    const assertionsByFile = new Map<string, QaAssertionResult[]>(req.testFiles.map((f) => [f, []]));
    for (const xmlPath of findGradleJunitXmlFiles(req.ownerDir)) {
      let xml: string;
      try { xml = fs.readFileSync(xmlPath, "utf8"); } catch { continue; }
      appendJunitClassAssertions(xml, req.testFiles, assertionsByFile);
    }
    return finalizeClassJunitBatch("gradle", req.testFiles, assertionsByFile, res, durationMs);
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
