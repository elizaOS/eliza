import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as TS from "typescript";
import { readStoryMarkup } from "./markup.ts";
import { loadConfig, ownerConfigFor } from "../config.ts";
import { readSpecs } from "../parse.ts";
import { redactStringSecrets } from "../redact.ts";
import { escapeRegex, localBin } from "../run.ts";
import { SUBDIR_VITEST_CONFIG_NAMES, VITEST_CONFIG_NAMES, scriptTests, type ScriptRegistration } from "../testing/typescript-evidence.ts";
import { citationHeading, citationKey, citations, citationTargets, fileCitationSpans, missingCitations, pool, shellQuote, tokenize, tsApi } from "../util.ts";
import {
  clearQaCache,
  computeStoryFingerprint,
  createQaFingerprintMemo,
  planQa,
  qaEvidence,
  recordQaReceipt,
  recordQaReceipts,
  type QaPlan,
  type QaPlanEntry,
  type QaReceipt,
  type QaReceiptStatus,
  type RecordQaReceiptInput,
} from "./cache.ts";
import { writeEvidenceBundle } from "./evidence.ts";
import {
  assertionFailure,
  DEFAULT_QA_TIMEOUT_MS,
  detectMissingPrebuildRemediation,
  matchAssertionToTestName,
  resolvePolyglotStoryTests,
  selectQaRunner,
  type QaAssertionResult,
  type QaBatchOutcome,
  type QaFileOutcome,
  type QaRunner,
} from "./runners.ts";
import { storyLinkProblems, discoverCodeDirs, gradleTarget, discoverStories, findStories, longestCodeDirPrefix, type QaStory } from "./stories.ts";

export interface QaCliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export const QA_USAGE = `usage: vibestack qa <command> [options]

Story-driven cached QA engine keyed to spec/**/*.md stories.

  trace [--story <query>] [--branch <name>] [--json]
      Trace prototype and interface markup through exact story and rule headings,
      Quint definitions, shell citations and active tests. Show the current QA
      receipt status separately. Fail on broken links.

  plan [--changed] [--base <ref>] [--story <query>] [--all] [--branch <name>] [--summary] [--json]
      Show per-story QA cache status (cached, stale, failed, new, uncovered) and
      which stories/tests would run. Use --summary for compact output without the full stories array.

  run [--changed] [--base <ref>] [--story <query>] [--all] [--no-cache] [--branch <name>] [--summary] [--json]
      Execute polyglot QA runners (Vitest, Cargo/nextest, pytest, Foundry, Swift, Gradle)
      only on test files linked to selected non-cached stories, recording pass/fail receipts
      in .cache/qa/receipts.json and writing structured failure evidence bundles under .cache/qa/evidence/.
      For long runs, set VIBESTACK_QA_TIMEOUT_MS to the limit per runner process in milliseconds
      (default ${DEFAULT_QA_TIMEOUT_MS}). Individual test deadlines still apply.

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

const SWITCH_KEYS: Record<string, "json" | "summary" | "changed" | "all" | "noCache"> = {
  "--json": "json",
  "--summary": "summary",
  "--changed": "changed",
  "--all": "all",
  "--no-cache": "noCache",
};

function parseFlags(args: readonly string[]): ParsedFlags {
  const out: ParsedFlags = { json: false, summary: false, all: false, noCache: false, positionals: [] };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      out.positionals.push(...args.slice(i + 1));
      break;
    }
    if (Object.hasOwn(SWITCH_KEYS, arg)) {
      out[SWITCH_KEYS[arg]] = true;
      continue;
    }

    const eqIdx = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (eqIdx > 2) {
      const flagName = arg.slice(0, eqIdx);
      const key = VALUE_FLAG_KEYS[flagName];
      if (!key) throw new Error(`unknown option: ${flagName}`);
      out[key] = arg.slice(eqIdx + 1);
      continue;
    }

    if (Object.hasOwn(VALUE_FLAG_KEYS, arg)) {
      const value = args[i + 1];
      const flag = value?.split("=", 1)[0];
      if (value === undefined || flag === "--" || Object.hasOwn(SWITCH_KEYS, flag) || Object.hasOwn(VALUE_FLAG_KEYS, flag)) {
        throw new Error(`${arg} requires a value`);
      }
      out[VALUE_FLAG_KEYS[arg]] = value;
      i += 1;
      continue;
    }

    if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
    out.positionals.push(arg);
  }
  return out;
}

const BROWSER_TEST_FILE_RE = /\.browser\.(?:spec|test)\.[^/.]+$/;

function isBrowserTestFile(file: string): boolean {
  return BROWSER_TEST_FILE_RE.test(file);
}

function findVitestConfig(dir: string): string | undefined {
  for (const name of VITEST_CONFIG_NAMES) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function findSubdirVitestConfig(absFile: string, ownerDir: string): string | undefined {
  const resolvedOwner = path.resolve(ownerDir);
  let dir = path.dirname(path.resolve(absFile));
  while (dir !== resolvedOwner) {
    const rel = path.relative(resolvedOwner, dir);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    for (const name of SUBDIR_VITEST_CONFIG_NAMES) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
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

type TestRange = { first: TS.LineAndCharacter; last: TS.LineAndCharacter };

interface ParsedTestBlock extends SurgicalBlockMatcher {
  runnerName: string;
  dynamic: boolean;
  source: TestRange;
  start: number;
  end: number;
}

export interface SurgicalBlockMatcher {
  kind: "describe" | "test";
  fullName: string;
  names?: readonly string[];
  range?: TestRange;
}

function parseTestBlocks(filePath: string, text: string, { tokens, blocks: registrations, statements }: ReturnType<typeof scriptTests> & ScriptRegistration): { blocks: ParsedTestBlock[]; hasDynamicBlock: boolean } {
  const ts = tsApi();
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const blocks: ParsedTestBlock[] = [];
  const suites: ParsedTestBlock[] = [];
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true);
  let statement = 0;
  for (const { from, open, to, suite } of registrations) {
    while (statement < statements.length && statements[statement].to < from) statement++;
    const enclosing = statements[statement];
    const firstInStatement = enclosing && enclosing.from <= from && to <= enclosing.to;
    const start = tokens[firstInStatement ? enclosing.from : from].pos;
    if (firstInStatement) statement++;
    const end = tokens[to].start + tokens[to].text.length;
    const first = source.getLineAndCharacterOfPosition(tokens[from].start);
    while (suites.length && start >= suites.at(-1)!.end) suites.pop();
    const parent = suites.at(-1);
    const arg = tokens[open + 1];
    scanner.setText(arg?.text ?? "");
    const kind = scanner.scan();
    const literal = kind === ts.SyntaxKind.StringLiteral || kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral;
    const title = literal && !scanner.isUnterminated() && [",", ")"].includes(tokens[open + 2]?.text)
      ? scanner.getTokenValue() : undefined;
    const names = [...parent?.names ?? [], title ?? "test at line " + (first.line + 1)];
    const dynamic = Boolean(parent?.dynamic) || title === undefined
      || tokens.slice(from, open).some((token) => token.text === "each" || token.text === "for" || token.text === "layer");
    const block: ParsedTestBlock = {
      kind: suite ? "describe" : "test", names, fullName: names.join(" "), runnerName: names.join(" > "), start, end, dynamic,
      source: { first, last: source.getLineAndCharacterOfPosition(end) },
    };
    blocks.push(block);
    if (suite) suites.push(block);
  }
  return { blocks, hasDynamicBlock: blocks.some((block) => block.dynamic) };
}

export interface SurgicalTestFilter {
  pattern: string;
  storyBlocks: Map<string, string[]>;
  storyMatchers: Map<string, SurgicalBlockMatcher[]>;
}

function formatSurgicalAnchor(block: ParsedTestBlock): string {
  return "^" + escapeRegex(block.runnerName) + (block.kind === "describe" ? " > " : "$");
}

function matchesSurgicalBlock(assertion: QaAssertionResult, block: SurgicalBlockMatcher): boolean {
  if (block.range) {
    if (!assertion.location) return false;
    const { first, last } = block.range;
    const line = assertion.location.line - 1;
    const column = assertion.location.column - 1;
    return (line > first.line || line === first.line && column >= first.character)
      && (line < last.line || line === last.line && column < last.character);
  }
  if (block.names && assertion.ancestorTitles) {
    const names = [...assertion.ancestorTitles, assertion.title];
    const rightLength = block.kind === "test" ? names.length === block.names.length : names.length > block.names.length;
    return rightLength && block.names.every((name, i) => names[i] === name);
  }
  const name = assertion.fullName.trim();
  if (block.kind === "test") {
    return name === block.fullName;
  }
  return name === block.fullName || (name.startsWith(block.fullName) && /^\s/.test(name.slice(block.fullName.length)));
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
  forAttribution = false,
): SurgicalTestFilter | undefined {
  if (selectedStories.length === 0 || !fs.existsSync(absTestFile)) return undefined;
  let text: string;
  try {
    text = fs.readFileSync(absTestFile, "utf8");
  } catch {
    return undefined;
  }

  const tokens = tokenize(text, absTestFile);
  if (!tokens) return undefined;
  const script = { tokens, ...scriptTests(tokens) };
  const { blocks, hasDynamicBlock } = parseTestBlocks(absTestFile, text, script);
  let wholeFile = blocks.length < 2 || hasDynamicBlock;
  if (wholeFile && !forAttribution) return undefined;
  const citations = fileCitationSpans(absTestFile, text, specDir, script);
  if (!citations.length) return undefined;

  const storyIdsByTarget = new Map<string, string[]>();
  const addTarget = (targetKey: string, storyId: string) => {
    const list = storyIdsByTarget.get(targetKey);
    if (list) list.push(storyId);
    else storyIdsByTarget.set(targetKey, [storyId]);
  };
  for (const story of selectedStories) {
    for (const title of story.citationHeadings) addTarget(`${story.spec}\0${title}`, story.id);
  }

  const storyBlocks = new Map<string, Set<string>>();
  const storyMatchers = new Map<string, Map<string, SurgicalBlockMatcher>>();
  for (const story of selectedStories) {
    storyBlocks.set(story.id, new Set());
    storyMatchers.set(story.id, new Map());
  }

  const selectedBlocks = new Set<ParsedTestBlock>();
  const seenNames = new Set<string>();
  const duplicateNames = new Set<string>();
  for (const block of blocks) {
    if (seenNames.has(block.runnerName)) duplicateNames.add(block.runnerName);
    seenNames.add(block.runnerName);
  }

  for (const { citation: row, start, end } of citations) {
    const matchedStoryIds = storyIdsByTarget.get(citationKey(row));
    if (!matchedStoryIds?.length) continue;

    const targetBlock = blocks.findLast((block) => block.start <= start && end <= block.end);
    if (!targetBlock) {
      // File-level citation (e.g. above imports): fall back safely to running the whole file.
      if (!forAttribution) return undefined;
      wholeFile = true;
      continue;
    }

    selectedBlocks.add(targetBlock);
    const { kind, fullName, names, source, dynamic, runnerName } = targetBlock;
    const matcher: SurgicalBlockMatcher = dynamic || duplicateNames.has(runnerName)
      ? { kind, fullName, range: source }
      : { kind, fullName, names };
    for (const storyId of matchedStoryIds) {
      storyBlocks.get(storyId)!.add(targetBlock.fullName);
      storyMatchers.get(storyId)!.set(String(targetBlock.start), matcher);
    }
  }

  if ([...storyBlocks.values()].some((set) => set.size === 0)) wholeFile = true;

  const isCoveredBySelected = (candidate: ParsedTestBlock): boolean => {
    for (const sel of selectedBlocks) {
      if (sel === candidate) return true;
      if (sel.start <= candidate.start && candidate.end <= sel.end) return true;
    }
    return false;
  };
  const hasUnselectedBlock = blocks.some((b) => !isCoveredBySelected(b));
  if ((wholeFile || !hasUnselectedBlock) && !forAttribution) return undefined;
  if (selectedBlocks.size === 0) return undefined;
  const pattern = wholeFile || !hasUnselectedBlock ? "" : [...new Set([...selectedBlocks].map(formatSurgicalAnchor))].sort().join("|");
  return {
    pattern,
    storyBlocks: new Map([...storyBlocks.entries()].map(([id, set]) => [id, [...set].sort()])),
    storyMatchers: new Map(
      [...storyMatchers.entries()].map(([id, map]) => [
        id,
        [...map.values()].sort((a, b) => a.fullName.localeCompare(b.fullName) || a.kind.localeCompare(b.kind)),
      ]),
    ),
  };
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
    journeyFiles: entry.story.journeyFiles,
    prototypeFiles: entry.story.prototypeFiles,
    uiFiles: entry.story.uiFiles,
    supportFiles: entry.story.supportFiles,
    driverFiles: entry.story.driverFiles,
    traceFiles: entry.story.traceFiles,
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

function attributeStoryFileOutcome(
  planRoot: string,
  specDir: string,
  storyId: string,
  testFile: string,
  batch: QaBatchOutcome | undefined,
  fileRes: QaFileOutcome,
  surgicalFilters: ReadonlyMap<string, SurgicalTestFilter>,
  storiesByTestFile: ReadonlyMap<string, QaStory[]>,
  polyglotStoryTestsCache: Map<string, Map<string, string[]> | undefined>,
): { passed: boolean; durationMs: number; messages: string[] } {
  const mappedMatchers = surgicalFilters.get(testFile)?.storyMatchers.get(storyId);
  let mappedPolyglotTests: readonly string[] | undefined;
  if (!mappedMatchers?.length && batch && batch.runnerId !== "vitest") {
    if (!polyglotStoryTestsCache.has(testFile)) {
      polyglotStoryTestsCache.set(
        testFile,
        resolvePolyglotStoryTests(
          path.join(planRoot, testFile),
          batch.runnerId,
          storiesByTestFile.get(testFile) ?? [],
          specDir,
        ),
      );
    }
    mappedPolyglotTests = polyglotStoryTestsCache.get(testFile)?.get(storyId);
  }

  if (mappedMatchers?.length || mappedPolyglotTests?.length) {
    const relevant = fileRes.assertions.filter((assertion) => mappedMatchers?.length
      ? mappedMatchers.some((block) => matchesSurgicalBlock(assertion, block))
      : mappedPolyglotTests?.some((name) => matchAssertionToTestName(assertion, name, testFile)));
    const matchedAssertions = relevant.filter((assertion) => assertion.status !== "skipped");
    const missing = mappedMatchers?.filter((matcher) => !matchedAssertions.some((a) => matchesSurgicalBlock(a, matcher)));
    const missingNames = mappedPolyglotTests?.filter((name) => !matchedAssertions.some((a) => matchAssertionToTestName(a, name, testFile)));
    if (matchedAssertions.length === 0 || missing?.length || missingNames?.length) {
      const expected = missing?.map((matcher) => matcher.fullName) ?? missingNames ?? [];
      return {
        passed: false,
        durationMs: 0,
        messages: [
          ...fileRes.messages,
          `no non-skipped assertions ran for story in ${testFile} (expected: ${expected.join(", ")})`,
        ],
      };
    }
    const durationMs = Math.round(matchedAssertions.reduce((sum, assertion) => sum + assertion.durationMs, 0));
    const failures = relevant.filter((assertion) => assertion.status !== "passed");
    const messages = failures.map((assertion) => {
      if (assertion.status === "skipped") return "skipped linked case " + assertion.fullName + " in " + testFile + ". Run every linked case before recording a pass.";
      return assertionFailure(assertion.fullName, assertion.failureMessages);
    });
    if (!fileRes.passed && !fileRes.assertions.some((assertion) => assertion.status === "failed")) {
      messages.push(...(fileRes.messages.length ? fileRes.messages : [`test file failed outside assertions (${testFile})`]));
    }
    return { passed: messages.length === 0, durationMs, messages };
  }

  return {
    passed: fileRes.passed,
    durationMs: fileRes.durationMs,
    messages: fileRes.passed ? [] : [...fileRes.messages],
  };
}

interface PlannedBatch {
  key: string;
  runner: QaRunner;
  prefix: string;
  ownerDir: string;
  configPath?: string;
  subProject?: string;
  files: string[];
  testNamePattern?: string;
}

function planQaBatches(
  root: string,
  specDir: string,
  testFiles: readonly string[],
  storiesByTestFile: ReadonlyMap<string, readonly QaStory[]>,
): { plannedBatches: PlannedBatch[]; surgicalFilters: Map<string, SurgicalTestFilter> } {
  const dirs = discoverCodeDirs(root);
  const rootHasVitestConfig = hasVitestConfig(root);
  const surgicalFilters = new Map<string, SurgicalTestFilter>();
  const groupedBatches = new Map<string, PlannedBatch>();
  const singleFileBatches: PlannedBatch[] = [];

  for (const file of testFiles) {
    const rawPrefix = longestCodeDirPrefix(file, dirs);
    const ownerLang = ownerConfigFor(root, rawPrefix).lang;
    const runner = selectQaRunner(file, ownerLang);

    const gradle = runner.id === "gradle" ? gradleTarget(root, file) : undefined;
    let prefix = gradle ? path.relative(root, gradle.moduleDir).split(path.sep).join("/") : rawPrefix;
    if (runner.id === "vitest" && prefix) {
      const candidateDir = path.join(root, prefix);
      if (!hasVitestConfig(candidateDir) && rootHasVitestConfig) prefix = "";
    }
    const ownerDir = gradle?.dir ?? (prefix ? path.join(root, prefix) : root);
    const configPath = runner.id === "vitest"
      ? findSubdirVitestConfig(path.join(root, file), ownerDir)
      : undefined;
    const vitestConfigDir = configPath ? path.dirname(configPath) : ownerDir;
    const subProject =
      runner.id === "vitest" && isBrowserTestFile(file) && hasBrowserProjectConfig(vitestConfigDir)
        ? "browser"
        : runner.id === "vitest" && isBrowserTestFile(file)
          ? "browser-unconfigured"
          : undefined;
    const vitestProject = subProject === "browser" ? "browser" : undefined;

    if (runner.id === "vitest") {
      const storiesInFile = storiesByTestFile.get(file) ?? [];
      const surgical = resolveSurgicalTestFilter(path.join(root, file), storiesInFile, specDir, true);
      if (surgical) surgicalFilters.set(file, surgical);
      if (surgical?.pattern) {
        singleFileBatches.push({
          key: `single:${runner.id}:${prefix}:${configPath ?? ""}:${subProject ?? "node"}:${file}`,
          runner,
          prefix,
          ownerDir,
          ...(configPath ? { configPath } : {}),
          ...(vitestProject ? { subProject: vitestProject } : {}),
          files: [file],
          testNamePattern: surgical.pattern,
        });
        continue;
      }
    }

    const device = runner.id === "gradle" && /(?:^|\/)src\/androidTest\//.test(file);
    const groupKey = `${runner.id}\0${ownerDir}\0${gradle?.task ?? ""}\0${configPath ?? ""}\0${device ? "device" : subProject ?? "default"}`;
    const existing = groupedBatches.get(groupKey);
    if (existing) existing.files.push(file);
    else {
      groupedBatches.set(groupKey, {
        key: groupKey,
        runner,
        prefix,
        ownerDir,
        ...(configPath ? { configPath } : {}),
        ...(vitestProject ? { subProject: vitestProject } : {}),
        files: [file],
      });
    }
  }

  return {
    plannedBatches: [
      ...[...groupedBatches.values()].sort((a, b) => a.key.localeCompare(b.key)),
      ...singleFileBatches.sort((a, b) => a.key.localeCompare(b.key)),
    ],
    surgicalFilters,
  };
}

function qaCommands(cwd: string, root: string, flags: ParsedFlags, tracing = false) {
  const target = flags.positionals.length ? " " + shellQuote(root) : "";
  const command = fs.existsSync(path.resolve(cwd, "vibestack/spec.ts")) ? "node vibestack/spec.ts"
    : target && localBin("vibestack", path.resolve(cwd)) ? "pnpm exec vibestack"
    : fs.existsSync(path.join(root, "package.json")) ? "pnpm" + (target ? " --dir" + target : "") + " exec vibestack"
    : "vibestack";
  const branch = flags.branch?.trim();
  const options = target + (branch ? " --branch=" + shellQuote(branch) : "");
  const story = flags.story ? " --story=" + shellQuote(flags.story) : "";
  const changed = flags.changed || (!flags.all && (tracing || !flags.story)) ? " --changed" : "";
  const selection = (flags.all ? " --all" : "") + changed + options + story
    + (flags.base ? " --base=" + shellQuote(flags.base) : "") + (flags.noCache ? " --no-cache" : "");
  return { run: command + " qa run" + selection, trace: command + " qa trace" + options, check: command + " check" + target };
}

async function executeQaRun(
  targetRoot: string,
  flags: ParsedFlags,
  cmd: ReturnType<typeof qaCommands>,
  out: (text: string) => void,
  err: (text: string) => void,
  retry?: { plan: QaPlan; started: number },
): Promise<number> {
  const started = retry?.started ?? performance.now();
  const plan = retry?.plan ?? planQa(targetRoot, {
    changed: flags.changed,
    base: flags.base,
    story: flags.story,
    all: flags.all,
    noCache: flags.noCache,
    branch: flags.branch,
  });

  const untested = plan.stories.filter((entry) => !entry.story.testFiles.length
    && (entry.story.srcFiles.length || entry.story.bindings.length)
    && ownerConfigFor(plan.root, entry.story.owner ? entry.story.owner + "/" : "").lang !== "specs-only");
  const missing = untested.length || (flags.story && (!plan.stories.length || plan.stories.some((e) => !e.story.testFiles.length)))
    || (flags.all && !plan.stories.some((entry) => entry.story.testFiles.length))
    ? {
      error: "No runnable test for " + (untested.map((entry) => entry.story.id).join(", ") || flags.story || "this project") + ".",
      next: "Run `" + cmd.trace + "`, use an exact story and add a cited shell test for implemented behavior. Then rerun `" + cmd.run + "`.",
    } : undefined;
  const testFiles = plan.selectedTestFiles;
  if (missing && !testFiles.length) {
    if (flags.json) out(JSON.stringify({ ok: false, ...missing, recorded: [], ranTestFiles: [] }) + "\n");
    else err(missing.error + "\nnext: " + missing.next + "\n");
    return 1;
  }
  const runnableStories = plan.selectedStories.filter((entry) => entry.story.testFiles.length > 0);

  const verify = "Run " + cmd.trace + " and " + cmd.check + " to verify the model and its shell.";
  if (testFiles.length === 0) {
    const durationMs = Math.round(performance.now() - started);
    const payload = {
      ok: true,
      next: verify,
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
      out(`qa run: skipped test execution (${plan.summary.cached} cached, ${plan.summary.uncovered} uncovered, 0 test files selected) in ${durationMs}ms\n`);
      for (const warning of plan.warnings) err(`warning: ${warning}\n`);
      out("next: " + verify + "\n");
    }
    return 0;
  }

  const specDir = loadConfig(plan.root).spec.dir;
  const storiesByTestFile = new Map<string, QaStory[]>();
  for (const entry of runnableStories) {
    for (const testFile of entry.story.testFiles) {
      const list = storiesByTestFile.get(testFile);
      if (list) list.push(entry.story);
      else storiesByTestFile.set(testFile, [entry.story]);
    }
  }

  const { plannedBatches, surgicalFilters } = planQaBatches(plan.root, specDir, testFiles, storiesByTestFile);

  const allFileResults = new Map<string, QaFileOutcome>();
  const batchByFile = new Map<string, QaBatchOutcome>();

  const runBatch = async (batch: PlannedBatch) => {
    const batchStories = new Map<string, readonly QaStory[]>();
    for (const file of batch.files) batchStories.set(file, storiesByTestFile.get(file) ?? []);
    const outcome = await batch.runner.runBatch({
      root: plan.root,
      ownerDir: batch.ownerDir,
      ownerRelPrefix: batch.prefix,
      testFiles: batch.files,
      storiesByFile: batchStories,
      specDir,
      ...(batch.configPath ? { configPath: batch.configPath } : {}),
      ...(batch.subProject ? { subProject: batch.subProject } : {}),
      ...(batch.testNamePattern ? { testNamePattern: batch.testNamePattern } : {}),
    });
    return { batch, outcome };
  };
  const vitestBatches = plannedBatches.filter((batch) => batch.runner.id === "vitest");
  const nodeBatches = vitestBatches.filter((batch) => !batch.files.some(isBrowserTestFile));
  const browserBatches = vitestBatches.filter((batch) => batch.files.some(isBrowserTestFile));
  const polyglotBatches = plannedBatches.filter((batch) => batch.runner.id !== "vitest");
  const nodeConcurrency = Math.min(4, Math.max(1, os.availableParallelism()));
  const browserConcurrency = Math.min(2, Math.max(1, Math.floor(os.availableParallelism() / 2)));
  const polyglotConcurrency = Math.min(4, Math.max(1, os.availableParallelism()));
  const outcomes = await Promise.all([
    pool(nodeBatches, runBatch, nodeConcurrency),
    pool(browserBatches, runBatch, browserConcurrency),
    pool(polyglotBatches, runBatch, polyglotConcurrency),
  ]);

  for (const { batch, outcome } of outcomes.flat()) {
    for (const file of batch.files) batchByFile.set(file, outcome);
    for (const [file, res] of outcome.fileResults) allFileResults.set(file, res);
  }

  const receiptInputs: RecordQaReceiptInput[] = [];
  const evidence: Array<{ storyId: string; summaryPath: string }> = [];
  const polyglotStoryTestsCache = new Map<string, Map<string, string[]> | undefined>();
  let failedCount = 0;

  for (const entry of runnableStories) {
    const storyMessages: string[] = [];
    const runnerRemediations = new Set<string>();
    let storyPassed = true;
    let storyDurationMs = 0;

    for (const testFile of entry.story.testFiles) {
      if (!entry.story.journeyFiles.includes(testFile)) {
        storyPassed = false;
        storyMessages.push("No active journey cites " + entry.story.id + " in " + testFile + ". Exercise the shell and restore the citation on that test.");
      }
      const batch = batchByFile.get(testFile);
      if (batch?.remediation) runnerRemediations.add(batch.remediation);
      const fileRes = allFileResults.get(testFile);
      if (!fileRes || batch?.timedOut) {
        storyPassed = false;
        const runnerLabel = !batch || batch.runnerId === "vitest" ? "Vitest" : batch.runnerId;
        const fallbackMsg = `${batch?.stderr ?? ""}\n${batch?.stdout ?? ""}`.trim().slice(-2000);
        const prefix = batch?.timedOut
          ? `${runnerLabel} batch timed out after ${batch.timeoutMs}ms. For longer runs, increase VIBESTACK_QA_TIMEOUT_MS per process (${testFile})`
          : `test file was not executed by ${runnerLabel} (${testFile})`;
        const message = fallbackMsg ? `${prefix}: ${fallbackMsg}` : prefix;
        if (batch?.timedOut) storyMessages.unshift(message);
        else storyMessages.push(message);
        if (!fileRes) continue;
      }

      const attributed = attributeStoryFileOutcome(
        plan.root,
        specDir,
        entry.story.id,
        testFile,
        batch,
        fileRes,
        surgicalFilters,
        storiesByTestFile,
        polyglotStoryTestsCache,
      );
      storyDurationMs += attributed.durationMs;
      if (!attributed.passed) {
        storyPassed = false;
        storyMessages.push(...attributed.messages);
      }
      if (batch && !batch.timedOut && (batch.exitCode !== 0 || batch.reportSuccess === false)
        && ![...batch.fileResults.values()].some((result) => !result.passed)) {
        storyPassed = false;
        const tail = `${batch.stderr}\n${batch.stdout}`.trim().slice(-2000);
        const prefix = `${batch.runnerId} batch exited with code ${batch.exitCode} (${testFile})`;
        storyMessages.push(tail ? `${prefix}: ${tail}` : prefix);
      }
    }

    if (!storyPassed) {
      const remediation = detectMissingPrebuildRemediation(storyMessages);
      if (remediation) runnerRemediations.add(remediation);
      for (const rem of runnerRemediations) {
        if (!storyMessages.includes(rem)) storyMessages.push(rem);
      }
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
        notes: storyMessages.length ? storyMessages : ["qa test run failed"],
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
      ...(storyMessages[0] ? { note: redactStringSecrets(storyMessages[0].split("\n", 1)[0]).slice(0, 200) } : {}),
      branch: plan.branch,
    });
  }

  const refreshed = planQa(plan.root, { all: true, branch: plan.branch });
  const current = new Map(refreshed.stories.map((entry) => [entry.story.id, entry]));
  if (!retry && !failedCount && plannedBatches.some((batch) => batch.runner.id === "cargo")) {
    const changed = runnableStories.filter((entry) => current.get(entry.story.id)?.fingerprint !== entry.fingerprint);
    const newLocks = new Set<string>();
    for (const entry of changed) {
      for (const file of current.get(entry.story.id)?.trackedFiles ?? []) {
        if (path.basename(file) === "Cargo.lock" && !entry.trackedFiles.includes(file)
          && entry.trackedFiles.includes(path.posix.join(path.posix.dirname(file), "Cargo.toml"))) {
          newLocks.add(path.join(plan.root, file));
        }
      }
    }
    if (newLocks.size) {
      const memo = createQaFingerprintMemo(readSpecs(plan.root), plan.root);
      for (const lock of newLocks) memo.fileExists.set(lock, false);
      if (changed.every((entry) => {
        const fresh = current.get(entry.story.id);
        return fresh && computeStoryFingerprint(plan.root, fresh.story, { memo }).fingerprint === entry.fingerprint;
      })) {
        for (const entry of changed) entry.fingerprint = current.get(entry.story.id)!.fingerprint;
        return executeQaRun(targetRoot, flags, cmd, out, err, { plan, started });
      }
    }
  }
  for (const input of receiptInputs) {
    if (current.get(input.storyId)?.fingerprint !== input.fingerprint && input.status === "pass") {
      input.status = "fail";
      input.note = "QA inputs changed during the run. Run " + cmd.run + " again.";
      failedCount++;
    }
  }
  const recorded = recordQaReceipts(plan.root, receiptInputs);
  const durationMs = Math.round(performance.now() - started);
  const ok = failedCount === 0 && !missing;
  const next = missing?.next ?? (ok ? verify
    : "Inspect the failed stories, repair their links or behavior, then rerun " + cmd.run + ".");
  const payload = {
    ok, next,
    error: missing?.error,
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
    if (missing) err(missing.error + "\n");
    out(`qa run: ${passedCount}/${recorded.length} stories passed (${testFiles.length} test files, ${plan.summary.cached} cached skipped) in ${durationMs}ms\n`);
    for (const warning of plan.warnings) err(`warning: ${warning}\n`);
    for (const receipt of recorded) {
      if (receipt.status === "fail" && receipt.note) err("  ✗ " + receipt.storyId + " " + receipt.note + "\n");
    }
    for (const item of evidence) {
      out(`  ✗ ${item.storyId} — evidence: ${item.summaryPath}\n`);
    }
    out("next: " + next + "\n");
  }
  return ok ? 0 : 1;
}

/**
 * CLI handler for `vibestack qa <plan|run|record|status|clean>`.
 * Returns the process exit code (0 on success, 1 on failure/invalid usage).
 */
export function storyQueryWritten(value: string): boolean {
  return value.replace(/(?:\p{Cc}|\p{Cf}|\p{Cs}|\p{Co}|\p{Cn}|\p{M}|\p{Default_Ignorable_Code_Point}|[\u11a7\u11ff\u{16fe4}]|[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u180f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\ufffc\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}])/gu, "").trim().length > 0;
}

export async function runQaCommand(
  args: readonly string[],
  root = process.cwd(),
  io: QaCliIo = {},
): Promise<number> {
  const out = io.stdout ?? ((text: string) => { process.stdout.write(text); });
  const err = io.stderr ?? ((text: string) => { process.stderr.write(text); });
  const [subcommand, ...rest] = args;
  const wantsJson = args.includes("--json");
  const fail = (message: string, next = "check the project path and arguments with `vibestack qa --help`, then retry the same command."): number => {
    if (wantsJson) out(`${JSON.stringify({ ok: false, error: message, next }, null, 2)}\n`);
    else err(`${message}\nnext: ${next}\n`);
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

  if (flags.positionals.length > 1) return fail("qa takes a single project directory");
  if (flags.story !== undefined && !storyQueryWritten(flags.story)) return fail("--story requires a nonempty query");
  const targetRoot = flags.positionals[0] ? path.resolve(root, flags.positionals[0]) : path.resolve(root);

  try {
    if (!fs.statSync(targetRoot, { throwIfNoEntry: false })?.isDirectory()) return fail("no project directory at " + targetRoot);
    const cmd = qaCommands(root, targetRoot, flags, subcommand === "trace");
    const { run, check, trace } = cmd;
    const noMatch = () => fail("no story matches " + flags.story, "Run `" + trace + "` to list the exact headings, then retry.");
    if (subcommand === "trace") {
      const dirs = discoverCodeDirs(targetRoot);
      const markup = readStoryMarkup(targetRoot, dirs);
      const specs = readSpecs(targetRoot);
      const rows = citations(targetRoot, dirs);
      const all = discoverStories(targetRoot, { markup, specs, citations: rows });
      const selected = flags.story ? findStories(all, flags.story) : all;
      if (flags.story && !selected.length) return noMatch();
      const invalid = new Set<string>();
      const problems = [...missingCitations(specs, rows), ...storyLinkProblems(targetRoot, all, markup, true, invalid)];
      const memo = createQaFingerprintMemo(specs, targetRoot);
      memo.codeDirs = dirs;
      const { assess } = qaEvidence(targetRoot, flags.branch?.trim() || undefined);
      const verification = (story: QaStory) => {
        const { fingerprint, unresolvedInput } = computeStoryFingerprint(targetRoot, story, { memo });
        const { status, reason, receipt } = assess(story, fingerprint, [], unresolvedInput);
        return { status, reason, fingerprint, ...(receipt ? { receipt: {
          status: receipt.status, branch: receipt.branch, recordedAt: receipt.recordedAt, manual: !!receipt.manual,
        } } : {}) };
      };
      const targets = citationTargets(specs);
      const stories = selected.map((story) => ({
        qa: verification(story),
        id: story.id, line: story.line, owner: story.owner ?? ".",
        lang: ownerConfigFor(targetRoot, story.owner ? story.owner + "/" : "").lang,
        module: story.specName,
        links: !invalid.has(story.id) && story.srcFiles.length && story.journeyFiles.length ? "linked" : story.srcFiles.length || story.testFiles.length || story.bindings.length ? "incomplete" : "model-only",
        rules: story.rules.map((rule) => ({ key: rule.key, line: rule.line, definitions: rule.defs, formalized: !!rule.code.trim() })),
        imports: story.importedSpecs, bindings: story.bindings, srcFiles: story.srcFiles, journeyFiles: story.journeyFiles,
        testFiles: story.testFiles, qaFiles: story.qaFiles, supportFiles: story.supportFiles,
        driverFiles: story.driverFiles, traceFiles: story.traceFiles,
        citations: rows.filter((row) => row.spec === story.spec && story.citationHeadings.includes(citationHeading(row)))
          .map((row) => ({ at: row.at, heading: citationHeading(row, targets) })),
      }));
      const summary = {
        total: stories.length, linked: stories.filter((story) => story.links === "linked").length,
        passing: stories.filter((story) => story.links === "linked" && story.qa.status === "cached").length,
        modelOnly: stories.filter((story) => story.links === "model-only").length,
        incomplete: stories.filter((story) => story.links === "incomplete").length,
      };
      const next = problems.length ? "Fix the named links, then rerun " + cmd.trace + " and " + cmd.check + "."
        : summary.passing < summary.linked ? "Run " + cmd.run + ", fix failures, then rerun " + cmd.trace + " and " + cmd.check + "."
        : summary.modelOnly || summary.incomplete ? "Run " + check + " for the model. Link any implemented shell and its active journey, then rerun " + trace + "."
        : "Run " + cmd.check + " to verify the model and shell together.";
      if (flags.json) out(JSON.stringify({ ok: !problems.length, problems, summary, stories, next }, null, 2) + "\n");
      else {
        for (const story of stories) {
          out(story.id + " (" + story.lang + ", " + story.module + ")\n");
          out("  QA      " + story.qa.status + " (" + story.qa.reason + ")\n");
          for (const mark of story.bindings) out("  " + mark.file + ":" + mark.line + (mark.quint ? " → " + mark.quint : "") + "\n");
          for (const rule of story.rules) out("  " + rule.line + " " + rule.key + " → " + (rule.definitions.join(", ") || (rule.formalized ? "Quint" : "missing Quint")) + "\n");
          if (story.driverFiles.length) out("  drivers " + story.driverFiles.join(", ") + "\n");
          if (story.traceFiles.length) out("  traces  " + story.traceFiles.join(", ") + "\n");
          out("  source  " + (story.srcFiles.join(", ") || "no shell citation") + "\n  tests   " + (story.journeyFiles.join(", ") || "no active journey") + "\n");
        }
        for (const problem of problems) err("✗ " + problem + "\n");
        out(summary.linked + "/" + summary.total + " linked, " + summary.passing + " linked and passing, " + summary.modelOnly + " without shell or test citations, " + summary.incomplete + " incomplete\n");
        out("next: " + next + "\n");
      }
      return problems.length ? 1 : 0;
    }

    if (subcommand === "plan") {
      const plan = planQa(targetRoot, {
        changed: flags.changed,
        base: flags.base,
        story: flags.story,
        all: flags.all,
        noCache: flags.noCache,
        branch: flags.branch,
      });
      if (flags.story && !plan.stories.length) return noMatch();
      const next = plan.stories.some((entry) => entry.story.testFiles.length)
        ? "Run `" + run + "` to exercise this selection, then run `" + check + "`."
        : "Run `" + check + "` for the model. Link a journey for any implemented shell.";
      if (flags.json) {
        out(`${JSON.stringify({ ok: true, next, ...serializePlan(plan, flags.summary) }, null, 2)}\n`);
      } else {
        out(formatPlanText(plan, "qa plan", flags.summary));
        out("next: " + next + "\n");
      }
      return 0;
    }

    if (subcommand === "status") {
      const plan = planQa(targetRoot, { all: true, branch: flags.branch });
      const covered = plan.stories.filter((e) => e.story.coverage === "covered").length;
      const uncovered = plan.stories.length - covered;
      const next = uncovered ? "Run `" + trace + "` and inspect the uncovered stories." : "Run `" + run + "` to verify changes.";
      const payload = {
        ok: true, next,
        coverage: { covered, uncovered, total: plan.stories.length },
        ...serializePlan(plan, flags.summary),
      };
      if (flags.json) {
        out(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        out(formatPlanText(plan, `qa status (${covered}/${plan.stories.length} stories covered)`, flags.summary));
        out("next: " + next + "\n");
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
        manual: true,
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
      return await executeQaRun(targetRoot, flags, cmd, out, err);
    }

    return fail(`unknown qa command: ${subcommand}`);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
