import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { heading } from "../parse.ts";
import { escapeRegex, findBin } from "../run.ts";
import { codeDirOf, fileCitations } from "../util.ts";
import {
  clearQaCache,
  computeStoryFingerprint,
  planQa,
  recordQaReceipt,
  recordQaReceipts,
  type QaPlan,
  type QaPlanEntry,
  type QaReceipt,
  type QaReceiptStatus,
  type RecordQaReceiptInput,
} from "./cache.ts";
import { writeEvidenceBundle } from "./evidence.ts";
import { discoverStories, findStories, type QaStory } from "./stories.ts";

export interface QaCliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export const QA_USAGE = `usage: vibestack qa <command> [options]

Story-driven cached QA engine keyed to spec/**/*.md stories.

  plan [--changed] [--base <ref>] [--story <query>] [--all] [--branch <name>] [--summary] [--json]
      Show per-story QA cache status (cached, stale, failed, new, uncovered) and
      which stories/tests would run. Use --summary for compact output without the full stories array.

  run [--changed] [--base <ref>] [--story <query>] [--all] [--no-cache] [--branch <name>] [--summary] [--json]
      Execute Vitest only on test files linked to selected non-cached stories,
      recording pass/fail receipts in .cache/qa/receipts.json and writing
      structured failure evidence bundles under .cache/qa/evidence/.

  record --story <id-or-query> --status <pass|fail> [--evidence <path>] [--note <text>] [--branch <name>] [--json]
      Record an exploratory or visual QA receipt keyed to the story's current fingerprint.

  status [--branch <name>] [--summary] [--json]
      Show story coverage and cache hit/stale/failed/new/uncovered breakdown.

  clean [--json]
      Clear .cache/qa/ receipts and evidence bundles.`;

interface ParsedFlags {
  json: boolean;
  summary: boolean;
  changed?: boolean;
  all: boolean;
  noCache: boolean;
  base?: string;
  story?: string;
  status?: string;
  evidence?: string;
  note?: string;
  branch?: string;
  positionals: string[];
}

const VALUE_FLAG_KEYS: Record<string, "base" | "story" | "status" | "evidence" | "note" | "branch"> = {
  "--base": "base",
  "--story": "story",
  "--status": "status",
  "--evidence": "evidence",
  "--note": "note",
  "--branch": "branch",
};

function parseFlags(args: readonly string[]): ParsedFlags {
  const out: ParsedFlags = { json: false, summary: false, all: false, noCache: false, positionals: [] };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      out.positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "--json") { out.json = true; continue; }
    if (arg === "--summary") { out.summary = true; continue; }
    if (arg === "--changed") { out.changed = true; continue; }
    if (arg === "--all") { out.all = true; continue; }
    if (arg === "--no-cache") { out.noCache = true; continue; }

    const eqIdx = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (eqIdx > 2) {
      const flagName = arg.slice(0, eqIdx);
      const key = VALUE_FLAG_KEYS[flagName];
      if (!key) throw new Error(`unknown option: ${flagName}`);
      out[key] = arg.slice(eqIdx + 1);
      continue;
    }

    const valueKey = VALUE_FLAG_KEYS[arg];
    if (valueKey) {
      const value = args[i + 1];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      out[valueKey] = value;
      i += 1;
      continue;
    }

    if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
    out.positionals.push(arg);
  }
  return out;
}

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

interface VitestAssertionOutcome {
  fullName: string;
  title: string;
  status: string;
  durationMs: number;
  failureMessages: string[];
}

interface VitestFileOutcome {
  passed: boolean;
  durationMs: number;
  messages: string[];
  assertions: VitestAssertionOutcome[];
}

interface VitestRunOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  fileResults: Map<string, VitestFileOutcome>;
}

const BROWSER_TEST_FILE_RE = /\.browser\.test\.[^/.]+$/;

function isBrowserTestFile(file: string): boolean {
  return BROWSER_TEST_FILE_RE.test(file);
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join("/");
}

const VITEST_CONFIG_NAMES = [
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.cts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
  "vitest.workspace.ts",
  "vitest.workspace.js",
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.js",
  "vite.config.mjs",
];

function findVitestConfig(dir: string): string | undefined {
  for (const name of VITEST_CONFIG_NAMES) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function hasVitestConfig(dir: string): boolean {
  return findVitestConfig(dir) !== undefined;
}

function hasBrowserProjectConfig(dir: string): boolean {
  const cfg = findVitestConfig(dir);
  if (!cfg) return false;
  try {
    const text = fs.readFileSync(cfg, "utf8");
    return text.includes("vibestack/testing/vitest")
      || /\bname\s*:\s*["']browser["']/.test(text)
      || /\bbrowser\s*:\s*\{/.test(text);
  } catch {
    return false;
  }
}

interface ParsedTestBlock {
  kind: "describe" | "test";
  title: string;
  fullName: string;
  startLine: number;
  endLine: number;
}

const LITERAL_TEST_CALL_RE = /^\s*(describe|it|test)(?:\.(?:only|skip|todo|concurrent|sequential|effect|scoped|live|layer|fails|skipIf|runIf))*\s*\(\s*(["'])((?:\\.|(?!\2)[^\\])*)\2/;
const DYNAMIC_TEST_CALL_RE = /^\s*(?:describe|it|test)\b/;

function countBraceDelta(line: string): number {
  let delta = 0;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "{") delta += 1;
    else if (ch === "}") delta -= 1;
  }
  return delta;
}

function isCommentOrBlankLine(trimmed: string): boolean {
  return !trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("*/");
}

function parseTestBlocks(lines: readonly string[]): { blocks: ParsedTestBlock[]; hasDynamicBlock: boolean } {
  const blocks: ParsedTestBlock[] = [];
  const stack: Array<{ block: ParsedTestBlock; closeDepth: number }> = [];
  let depth = 0;
  let hasDynamicBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i];
    const literalMatch = LITERAL_TEST_CALL_RE.exec(line);
    const prevDepth = depth;
    const delta = countBraceDelta(line);
    const nextDepth = prevDepth + delta;

    if (literalMatch) {
      const kind = literalMatch[1] === "describe" ? "describe" : "test";
      const title = literalMatch[3].replace(/\\(.)/g, "$1");
      const ancestors = stack.filter((s) => s.block.kind === "describe").map((s) => s.block.title);
      const fullName = [...ancestors, title].join(" ");
      const block: ParsedTestBlock = { kind, title, fullName, startLine: lineNum, endLine: lineNum };
      blocks.push(block);
      if (delta > 0) {
        stack.push({ block, closeDepth: prevDepth });
      }
    } else if (DYNAMIC_TEST_CALL_RE.test(line) && /\.(?:each|for)\s*\(|\(\s*`/.test(line)) {
      hasDynamicBlock = true;
    }

    depth = nextDepth;
    while (stack.length > 0 && depth <= stack[stack.length - 1].closeDepth) {
      const popped = stack.pop()!;
      popped.block.endLine = lineNum;
    }
  }

  while (stack.length > 0) {
    const popped = stack.pop()!;
    popped.block.endLine = lines.length;
  }

  return { blocks, hasDynamicBlock };
}

export interface SurgicalTestFilter {
  pattern: string;
  storyBlocks: Map<string, string[]>;
}

/**
 * Resolve a surgical Vitest `-t` filter for `absTestFile` when every selected story's
 * citations map cleanly to concrete `describe`/`it`/`test` blocks and at least one
 * unselected block exists in the file. Returns `undefined` to safely run the whole file.
 */
export function resolveSurgicalTestFilter(
  absTestFile: string,
  selectedStories: readonly QaStory[],
  specDir = "spec",
): SurgicalTestFilter | undefined {
  if (selectedStories.length === 0 || !fs.existsSync(absTestFile)) return undefined;
  let text: string;
  try {
    text = fs.readFileSync(absTestFile, "utf8");
  } catch {
    return undefined;
  }

  const lines = text.split(/\r?\n/);
  const { blocks, hasDynamicBlock } = parseTestBlocks(lines);
  if (blocks.length < 2 || hasDynamicBlock) return undefined;

  const blockByStartLine = new Map<number, ParsedTestBlock>();
  for (const block of blocks) blockByStartLine.set(block.startLine, block);

  const citations = fileCitations(absTestFile, text, specDir);
  if (!citations.length) return undefined;

  const storyIdsByTarget = new Map<string, string[]>();
  const addTarget = (targetKey: string, storyId: string) => {
    const list = storyIdsByTarget.get(targetKey);
    if (list) list.push(storyId);
    else storyIdsByTarget.set(targetKey, [storyId]);
  };
  for (const story of selectedStories) {
    addTarget(`${story.spec}\0${story.title}`, story.id);
    for (const rule of story.rules) {
      addTarget(`${story.spec}\0${heading(rule)}`, story.id);
    }
  }

  const storyBlocks = new Map<string, Set<string>>();
  for (const story of selectedStories) storyBlocks.set(story.id, new Set());

  const selectedBlocks = new Set<ParsedTestBlock>();

  for (const row of citations) {
    const matchedStoryIds = storyIdsByTarget.get(`${row.spec}\0${row.heading}`);
    if (!matchedStoryIds?.length) continue;

    const colon = row.at.lastIndexOf(":");
    const citeLine = colon > 0 ? Number.parseInt(row.at.slice(colon + 1), 10) : NaN;
    if (!Number.isFinite(citeLine)) return undefined;

    let targetBlock: ParsedTestBlock | undefined = blockByStartLine.get(citeLine);
    if (!targetBlock) {
      for (let ln = citeLine + 1; ln <= lines.length; ln++) {
        const candidate = blockByStartLine.get(ln);
        if (candidate) {
          targetBlock = candidate;
          break;
        }
        if (!isCommentOrBlankLine(lines[ln - 1].trim())) break;
      }
    }
    if (!targetBlock) {
      const enclosing = blocks.filter((b) => b.startLine <= citeLine && citeLine <= b.endLine);
      if (enclosing.length > 0) {
        targetBlock = enclosing[enclosing.length - 1];
      }
    }
    if (!targetBlock) {
      // File-level citation (e.g. above imports): fall back safely to running the whole file.
      return undefined;
    }

    selectedBlocks.add(targetBlock);
    for (const storyId of matchedStoryIds) {
      storyBlocks.get(storyId)!.add(targetBlock.fullName);
    }
  }

  for (const set of storyBlocks.values()) {
    if (set.size === 0) return undefined;
  }

  const isCoveredBySelected = (candidate: ParsedTestBlock): boolean => {
    for (const sel of selectedBlocks) {
      if (sel === candidate) return true;
      if (sel.startLine <= candidate.startLine && candidate.endLine <= sel.endLine) return true;
    }
    return false;
  };
  const hasUnselectedBlock = blocks.some((b) => !isCoveredBySelected(b));
  if (!hasUnselectedBlock) return undefined;

  const uniqueNames = [...new Set([...selectedBlocks].map((b) => b.fullName))].sort();
  if (!uniqueNames.length) return undefined;

  const pattern = uniqueNames.map((name) => escapeRegex(name)).join("|");
  return {
    pattern,
    storyBlocks: new Map([...storyBlocks.entries()].map(([id, set]) => [id, [...set].sort()])),
  };
}

const MISSING_PREBUILD_ERROR_RE = /(?:Cannot find module|Failed to resolve import|ERR_MODULE_NOT_FOUND|ENOENT|Could not resolve)[^\n]*(?:(?:^|[/'"`\s])(?:gen|generated|dist\/test-web|dist)\/|theme\.css)/i;

function detectMissingPrebuildRemediation(messages: readonly string[]): string | undefined {
  for (const msg of messages) {
    if (MISSING_PREBUILD_ERROR_RE.test(msg)) {
      return "Remediation: generated or built artifacts appear missing (e.g. gen/, generated/, dist/). Run `pnpm gen` or `pnpm build` before `vibestack qa run`.";
    }
  }
  return undefined;
}

interface VitestBatchOptions {
  project?: string;
  testNamePattern?: string;
}

async function runVitestBatch(
  root: string,
  pkgDir: string,
  relTestFiles: readonly string[],
  options: VitestBatchOptions = {},
): Promise<VitestRunOutcome> {
  const vitestBin = findBin("vitest", pkgDir) ?? findBin("vitest", root);
  if (!vitestBin) {
    throw new Error("vitest is not installed; run pnpm install");
  }

  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-qa-vitest-"));
  const reportFile = path.join(reportDir, "report.json");
  const started = performance.now();

  const args = [
    "run",
    ...(options.project ? ["--project", options.project] : []),
    ...(options.testNamePattern ? ["-t", options.testNamePattern] : []),
    "--reporter=json",
    "--outputFile",
    reportFile,
    ...relTestFiles,
  ];

  try {
    const result = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        vitestBin,
        args,
        {
          cwd: pkgDir,
          env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      child.once("error", reject);
      child.once("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
    });

    const durationMs = Math.round(performance.now() - started);
    const fileResults = new Map<string, VitestFileOutcome>();
    const realRoot = fs.realpathSync(root);

    if (fs.existsSync(reportFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(reportFile, "utf8")) as { testResults?: VitestJsonFileResult[] };
        for (const item of parsed.testResults ?? []) {
          if (!item.name) continue;
          let realFile = item.name;
          try { realFile = fs.realpathSync(item.name); } catch { /* keep raw path */ }
          const key = toPosix(path.relative(realRoot, realFile));
          const messages: string[] = [];
          if (item.message) messages.push(item.message.trim());
          const assertions: VitestAssertionOutcome[] = [];
          for (const assertion of item.assertionResults ?? []) {
            const fullName = assertion.fullName || assertion.title || "test";
            const title = assertion.title || fullName;
            const status = assertion.status || "unknown";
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
          fileResults.set(key, {
            passed: item.status === "passed",
            durationMs: fileDurationMs,
            messages,
            assertions,
          });
        }
      } catch {
        // Fall back to process exit code below.
      }
    }

    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs,
      fileResults,
    };
  } finally {
    fs.rmSync(reportDir, { recursive: true, force: true });
  }
}

function summarizeStoryForJson(entry: QaPlanEntry) {
  return {
    id: entry.story.id,
    slug: entry.story.slug,
    spec: entry.story.spec,
    title: entry.story.title,
    line: entry.story.line,
    coverage: entry.story.coverage,
    status: entry.status,
    selected: entry.selected,
    fingerprint: entry.fingerprint,
    srcFiles: entry.story.srcFiles,
    testFiles: entry.story.testFiles,
    qaFiles: entry.story.qaFiles,
    changedFiles: entry.changedFiles,
    reason: entry.reason,
    ...(entry.receipt ? { receipt: entry.receipt } : {}),
  };
}

function serializePlan(plan: QaPlan, compact = false) {
  const base = {
    root: plan.root,
    branch: plan.branch,
    defaultBranch: plan.defaultBranch,
    changedFiles: plan.changedFiles,
    unmappedChangedFiles: plan.unmappedChangedFiles,
    ...(plan.warnings.length ? { warnings: plan.warnings } : {}),
    summary: plan.summary,
    selectedTestFiles: plan.selectedTestFiles,
  };
  if (compact) {
    return {
      ...base,
      selectedStoryIds: plan.selectedStories.map((entry) => entry.story.id),
    };
  }
  return {
    ...base,
    stories: plan.stories.map(summarizeStoryForJson),
  };
}

function formatPlanText(plan: QaPlan, title: string, compact = false): string {
  const { summary } = plan;
  const lines = [
    `${title} (branch: ${plan.branch})`,
    `  stories: ${summary.total} total | ${summary.cached} cached | ${summary.stale} stale | ${summary.failed} failed | ${summary.new} new | ${summary.uncovered} uncovered`,
  ];
  if (!compact) {
    for (const entry of plan.stories) {
      const marker = entry.selected ? "*" : " ";
      lines.push(`  ${marker} [${entry.status.padEnd(9)}] ${entry.story.id} — ${entry.reason}`);
    }
  }
  if (plan.selectedTestFiles.length) {
    lines.push(`  selected tests (${plan.selectedTestFiles.length}): ${plan.selectedTestFiles.join(", ")}`);
  }
  if (plan.unmappedChangedFiles.length) {
    lines.push(`  unmapped changed files (${plan.unmappedChangedFiles.length}): ${plan.unmappedChangedFiles.join(", ")}`);
  }
  for (const warning of plan.warnings) {
    lines.push(`  warning: ${warning}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatStoryRef(story: QaStory) {
  return {
    id: story.id,
    slug: story.slug,
    spec: story.spec,
    title: story.title,
    line: story.line,
    coverage: story.coverage,
  };
}

async function executeQaRun(
  targetRoot: string,
  flags: ParsedFlags,
  out: (text: string) => void,
  err: (text: string) => void,
): Promise<number> {
  const started = performance.now();
  const plan = planQa(targetRoot, {
    changed: flags.changed,
    base: flags.base,
    story: flags.story,
    all: flags.all,
    noCache: flags.noCache,
    branch: flags.branch,
  });

  const runnableStories = plan.selectedStories.filter((entry) => entry.story.testFiles.length > 0);
  const testFiles = [...new Set(runnableStories.flatMap((entry) => entry.story.testFiles))].sort();

  if (testFiles.length === 0) {
    const durationMs = Math.round(performance.now() - started);
    const payload = {
      ok: true,
      skipped: true,
      durationMs,
      ranTestFiles: [] as string[],
      recorded: [] as QaReceipt[],
      evidence: [] as Array<{ storyId: string; summaryPath: string }>,
      plan: serializePlan(plan, flags.summary),
    };
    if (flags.json) {
      out(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      out(`qa run: skipped Vitest (${plan.summary.cached} cached, ${plan.summary.uncovered} uncovered, 0 test files selected) in ${durationMs}ms\n`);
      for (const warning of plan.warnings) err(`warning: ${warning}\n`);
    }
    return 0;
  }

  const specDir = loadConfig(plan.root).spec.dir;
  const rootHasConfig = hasVitestConfig(plan.root);
  const batchPrefixFor = (file: string): string => {
    const prefix = codeDirOf(file);
    if (!prefix) return "";
    const pkgDir = path.join(plan.root, prefix);
    if (!hasVitestConfig(pkgDir) && rootHasConfig) return "";
    return prefix;
  };

  const storiesByTestFile = new Map<string, QaStory[]>();
  for (const entry of runnableStories) {
    for (const testFile of entry.story.testFiles) {
      const list = storiesByTestFile.get(testFile);
      if (list) list.push(entry.story);
      else storiesByTestFile.set(testFile, [entry.story]);
    }
  }

  const surgicalFilters = new Map<string, SurgicalTestFilter>();
  for (const testFile of testFiles) {
    const storiesInFile = storiesByTestFile.get(testFile) ?? [];
    const filter = resolveSurgicalTestFilter(path.join(plan.root, testFile), storiesInFile, specDir);
    if (filter) surgicalFilters.set(testFile, filter);
  }

  interface PlannedBatch {
    key: string;
    prefix: string;
    pkgDir: string;
    browser: boolean;
    files: string[];
    testNamePattern?: string;
  }

  const groupedBatches = new Map<string, PlannedBatch>();
  const singleFileBatches: PlannedBatch[] = [];

  for (const file of testFiles) {
    const prefix = batchPrefixFor(file);
    const pkgDir = prefix ? path.join(plan.root, prefix) : plan.root;
    const browser = isBrowserTestFile(file);
    const surgical = surgicalFilters.get(file);
    if (surgical) {
      singleFileBatches.push({
        key: `single:${prefix}:${browser ? "browser" : "node"}:${file}`,
        prefix,
        pkgDir,
        browser,
        files: [file],
        testNamePattern: surgical.pattern,
      });
      continue;
    }
    const key = `${prefix}\0${browser ? "browser" : "node"}`;
    const existing = groupedBatches.get(key);
    if (existing) existing.files.push(file);
    else groupedBatches.set(key, { key, prefix, pkgDir, browser, files: [file] });
  }

  const plannedBatches = [
    ...[...groupedBatches.values()].sort((a, b) => a.key.localeCompare(b.key)),
    ...singleFileBatches.sort((a, b) => a.key.localeCompare(b.key)),
  ];

  const allFileResults = new Map<string, VitestFileOutcome>();
  const batchByFile = new Map<string, VitestRunOutcome>();

  for (const batch of plannedBatches) {
    const pkgRelFiles = batch.files.map((file) => batch.prefix ? file.slice(batch.prefix.length) : file);
    const project = batch.browser && hasBrowserProjectConfig(batch.pkgDir) ? "browser" : undefined;
    const outcome = await runVitestBatch(plan.root, batch.pkgDir, pkgRelFiles, {
      ...(project ? { project } : {}),
      ...(batch.testNamePattern ? { testNamePattern: batch.testNamePattern } : {}),
    });
    for (const file of batch.files) batchByFile.set(file, outcome);
    for (const [file, res] of outcome.fileResults) {
      allFileResults.set(file, res);
    }
  }

  const receiptInputs: RecordQaReceiptInput[] = [];
  const evidence: Array<{ storyId: string; summaryPath: string }> = [];
  let failedCount = 0;

  for (const entry of runnableStories) {
    const storyMessages: string[] = [];
    let storyPassed = true;
    let storyDurationMs = 0;

    for (const testFile of entry.story.testFiles) {
      const batch = batchByFile.get(testFile);
      const fileRes = allFileResults.get(testFile);
      if (!fileRes) {
        storyPassed = false;
        const fallbackMsg = `${batch?.stderr ?? ""}\n${batch?.stdout ?? ""}`.trim().slice(-2000);
        storyMessages.push(
          fallbackMsg
            ? `test file was not executed by Vitest (${testFile}): ${fallbackMsg}`
            : `test file was not executed by Vitest (${testFile})`,
        );
        continue;
      }

      const surgical = surgicalFilters.get(testFile);
      const mappedBlocks = surgical?.storyBlocks.get(entry.story.id);
      if (mappedBlocks?.length && fileRes.assertions.length > 0) {
        const matchedAssertions = fileRes.assertions.filter(
          (a) => a.status !== "skipped" && a.status !== "pending"
            && mappedBlocks.some((block) => a.fullName.includes(block) || a.title === block),
        );
        if (matchedAssertions.length > 0) {
          storyDurationMs += Math.round(matchedAssertions.reduce((sum, a) => sum + a.durationMs, 0));
          for (const assertion of matchedAssertions) {
            if (assertion.status !== "passed") {
              storyPassed = false;
              const details = assertion.failureMessages.join("\n").trim();
              storyMessages.push(details ? `${assertion.fullName}: ${details}` : assertion.fullName);
            }
          }
          continue;
        }
      }

      storyDurationMs += fileRes.durationMs;
      if (!fileRes.passed) {
        storyPassed = false;
        storyMessages.push(...fileRes.messages);
      }
    }

    if (!storyPassed) {
      const remediation = detectMissingPrebuildRemediation(storyMessages);
      if (remediation) storyMessages.push(remediation);
    }

    let evidenceDir: string | undefined;
    if (!storyPassed) {
      failedCount++;
      const written = writeEvidenceBundle(plan.root, entry.story.slug, {
        storyId: entry.story.id,
        status: "fail",
        timestamp: new Date().toISOString(),
        consoleErrors: [],
        pageErrors: [],
        failedRequests: [],
        overflowFindings: [],
        notes: storyMessages.length ? storyMessages : ["vitest run failed"],
      });
      evidenceDir = written.evidenceDir;
      evidence.push({ storyId: entry.story.id, summaryPath: written.summaryPath });
    }

    receiptInputs.push({
      storyId: entry.story.id,
      fingerprint: entry.fingerprint,
      status: storyPassed ? "pass" : "fail",
      durationMs: storyDurationMs,
      testFiles: entry.story.testFiles,
      ...(evidenceDir ? { evidenceDir } : {}),
      ...(storyMessages[0] ? { note: storyMessages[0].split("\n", 1)[0].slice(0, 200) } : {}),
      branch: plan.branch,
    });
  }

  const recorded = recordQaReceipts(plan.root, receiptInputs);
  const durationMs = Math.round(performance.now() - started);
  const ok = failedCount === 0;
  const payload = {
    ok,
    skipped: false,
    durationMs,
    ranTestFiles: testFiles,
    recorded,
    evidence,
    plan: serializePlan(plan, flags.summary),
  };

  if (flags.json) {
    out(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    const passedCount = recorded.length - failedCount;
    out(`qa run: ${passedCount}/${recorded.length} stories passed (${testFiles.length} test files, ${plan.summary.cached} cached skipped) in ${durationMs}ms\n`);
    for (const warning of plan.warnings) err(`warning: ${warning}\n`);
    for (const item of evidence) {
      out(`  ✗ ${item.storyId} — evidence: ${item.summaryPath}\n`);
    }
  }
  return ok ? 0 : 1;
}

/**
 * CLI handler for `vibestack qa <plan|run|record|status|clean>`.
 * Returns the process exit code (0 on success, 1 on failure/invalid usage).
 */
export async function runQaCommand(
  args: readonly string[],
  root = process.cwd(),
  io: QaCliIo = {},
): Promise<number> {
  const out = io.stdout ?? ((text: string) => { process.stdout.write(text); });
  const err = io.stderr ?? ((text: string) => { process.stderr.write(text); });
  const [subcommand, ...rest] = args;
  const wantsJson = args.includes("--json");
  const fail = (message: string): number => {
    if (wantsJson) out(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    else err(`${message}\n`);
    return 1;
  };

  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    out(`${QA_USAGE}\n`);
    return 0;
  }

  let flags: ParsedFlags;
  try {
    flags = parseFlags(rest);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  const targetRoot = flags.positionals[0] ? path.resolve(root, flags.positionals[0]) : path.resolve(root);

  try {
    if (subcommand === "plan") {
      const plan = planQa(targetRoot, {
        changed: flags.changed,
        base: flags.base,
        story: flags.story,
        all: flags.all,
        noCache: flags.noCache,
        branch: flags.branch,
      });
      if (flags.json) {
        out(`${JSON.stringify({ ok: true, ...serializePlan(plan, flags.summary) }, null, 2)}\n`);
      } else {
        out(formatPlanText(plan, "qa plan", flags.summary));
      }
      return 0;
    }

    if (subcommand === "status") {
      const plan = planQa(targetRoot, { all: true, branch: flags.branch });
      const covered = plan.stories.filter((e) => e.story.coverage === "covered").length;
      const uncovered = plan.stories.length - covered;
      const payload = {
        ok: true,
        coverage: { covered, uncovered, total: plan.stories.length },
        ...serializePlan(plan, flags.summary),
      };
      if (flags.json) {
        out(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        out(formatPlanText(plan, `qa status (${covered}/${plan.stories.length} stories covered)`, flags.summary));
      }
      return 0;
    }

    if (subcommand === "clean") {
      const result = clearQaCache(targetRoot);
      if (flags.json) {
        out(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
      } else {
        out(result.removed ? `cleared QA cache: ${result.path}\n` : `QA cache already clean: ${result.path}\n`);
      }
      return 0;
    }

    if (subcommand === "record") {
      if (!flags.story?.trim()) {
        return fail("record requires --story <id-or-query>");
      }
      if (flags.status !== "pass" && flags.status !== "fail") {
        return fail("record requires --status <pass|fail>");
      }
      const stories = discoverStories(targetRoot);
      const matches = findStories(stories, flags.story);
      if (matches.length === 0) {
        return fail(`no story matched "${flags.story}"`);
      }
      if (matches.length > 1) {
        return fail(`multiple stories matched "${flags.story}": ${matches.map((m) => m.id).join(", ")}`);
      }
      const story = matches[0];
      const fp = computeStoryFingerprint(targetRoot, story);
      const receipt = recordQaReceipt(targetRoot, {
        storyId: story.id,
        fingerprint: fp.fingerprint,
        status: flags.status as QaReceiptStatus,
        ...(story.testFiles.length ? { testFiles: story.testFiles } : {}),
        ...(flags.evidence ? { evidenceDir: flags.evidence } : {}),
        ...(flags.note ? { note: flags.note } : {}),
        ...(flags.branch ? { branch: flags.branch } : {}),
      });
      if (flags.json) {
        out(`${JSON.stringify({ ok: true, story: formatStoryRef(story), receipt }, null, 2)}\n`);
      } else {
        out(`recorded [${receipt.status}] ${story.id} (${receipt.fingerprint.slice(0, 12)})\n`);
      }
      return 0;
    }

    if (subcommand === "run") {
      return await executeQaRun(targetRoot, flags, out, err);
    }

    return fail(`unknown qa command: ${subcommand}`);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
