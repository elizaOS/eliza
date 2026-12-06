import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { readPnpmWorkspaceDirs } from "../emulate/registry.ts";
import { heading, isKind, isStd, readSpecs, specFiles, type Rule, type Spec } from "../parse.ts";
import { citations, codeDirOf, codeDirs, isTestFile, owner, parseTomlStringArray, UNREAD, workspacePackages, type Citation } from "../util.ts";

export { readPnpmWorkspaceDirs };

export type StoryCoverage = "covered" | "uncovered";

/** Canonical QA story record derived directly from `spec/**\/*.md` `## Story:` headings. */
export interface QaStory {
  /** Exact Vibestack citation identifier: `<spec-path>, "Story: Title"`. */
  id: string;
  /** Filesystem-safe deterministic slug unique within the project. */
  slug: string;
  /** Spec file path relative to project root (POSIX). */
  spec: string;
  /** Parsed spec module name. */
  specName: string;
  /** Monorepo owner directory (e.g. `apps/app`), when the spec belongs to an owner package. */
  owner?: string;
  /** Exact `##` heading title (e.g. `"Story: Say hello"`). */
  title: string;
  /** 1-based line number of the `## Story:` heading in `spec`. */
  line: number;
  /** Story prose text between the heading and its first `###` rule. */
  prose: string;
  /** All `###` rules defined under this story. */
  rules: Rule[];
  /** Spec files transitively imported by this story's spec (POSIX paths, including `std/`). */
  importedSpecs: string[];
  /** Citing implementation source files (POSIX paths relative to root). */
  srcFiles: string[];
  /** Citing test files runnable by Vitest (POSIX paths relative to root). */
  testFiles: string[];
  /** Citing QA/E2E/flow files (POSIX paths relative to root). */
  qaFiles: string[];
  /** Whether the story has at least one citing test or QA flow. */
  coverage: StoryCoverage;
}

const STORY_HEADING = /^Story:\s*/i;
const QA_FILE_PATTERN = /(?:^|\/)(?:qa|e2e|capture)\/|(?:\.qa(?:\.test)?|\.flow)\.[^/.]+$/;
const JS_TEST_FILE_PATTERN = /\.(?:test|spec)\.[^/.]+$/;
const RUST_TEST_FILE_PATTERN = /(?:^|\/)tests\/.*\.rs$|_test\.rs$/;
const RUST_DRIVER_FILE_PATTERN = /(?:^|\/)driver_[^/]+\.rs$/;
const PYTHON_TEST_FILE_PATTERN = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/;
const SOLIDITY_TEST_FILE_PATTERN = /\.t\.sol$/;
const SOLIDITY_GENERATED_BASE_PATTERN = /(?:^|\/)test\/gen\/[^/]*ConformanceBase\.t\.sol$/;
const SWIFT_TEST_FILE_PATTERN = /Tests?\.swift$/;
const KOTLIN_TEST_FILE_PATTERN = /Tests?\.kt$/;
const POLYGLOT_PROJECT_MANIFESTS = [
  "Cargo.toml",
  "pyproject.toml",
  "foundry.toml",
  "Package.swift",
  "settings.gradle",
  "settings.gradle.kts",
  "build.gradle",
  "build.gradle.kts",
] as const;
const SKIP_DISCOVERY_ROOT_DIRS = new Set(["test", "tests", "fixtures", "examples", "template", "emulators", "gen"]);

/** Turn a spec path and story title into a filesystem-safe slug. */
export function slugifyStory(specFile: string, title: string): string {
  const specStem = specFile
    .replaceAll("\\", "/")
    .replace(/^[^/]+\//, "")
    .replace(/\.md$/i, "");
  const cleanTitle = title.replace(STORY_HEADING, "");
  const cleanPart = (value: string) => value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const left = cleanPart(specStem);
  const right = cleanPart(cleanTitle);
  return [left, right].filter(Boolean).join("--") || "story";
}

/** Find the longest matching non-empty prefix from `dirs` for `file` (or `""` if root-level). */
export function longestCodeDirPrefix(file: string, dirs?: readonly string[]): string {
  return codeDirOf(file, dirs && dirs.length > 0 ? dirs : undefined);
}

export function stripLeadingCodeDir(file: string, dirs?: readonly string[]): string {
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//, "");
  const prefix = longestCodeDirPrefix(normalized, dirs);
  return prefix ? normalized.slice(prefix.length) : normalized;
}

function isQaPath(file: string): boolean {
  return QA_FILE_PATTERN.test(file);
}

function rustFileHasInlineTests(absPath: string): boolean {
  try {
    const text = fs.readFileSync(absPath, "utf8");
    return /#\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(text) && /#\[(?:\s*[a-zA-Z0-9_]+::)*test\b/.test(text);
  } catch {
    return false;
  }
}

export function isRunnableTestPath(file: string, dirs?: readonly string[], root?: string): boolean {
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//, "");
  if (/(?:^|\/)test\/drivers\//.test(normalized)) return false;
  if (RUST_DRIVER_FILE_PATTERN.test(normalized)) return false;
  if (SOLIDITY_GENERATED_BASE_PATTERN.test(normalized)) return false;

  const local = stripLeadingCodeDir(normalized, dirs);
  if (isTestFile(local)) return true;
  if (JS_TEST_FILE_PATTERN.test(local)) return true;
  if (RUST_TEST_FILE_PATTERN.test(local)) return true;
  if (PYTHON_TEST_FILE_PATTERN.test(local)) return true;
  if (SOLIDITY_TEST_FILE_PATTERN.test(local)) return true;
  if (SWIFT_TEST_FILE_PATTERN.test(local)) return true;
  if (KOTLIN_TEST_FILE_PATTERN.test(local)) return true;
  if (local.endsWith(".rs") && root && rustFileHasInlineTests(path.join(root, normalized))) return true;
  return false;
}

const parseTomlMembers = parseTomlStringArray;

function expandDirGlob(root: string, pattern: string): string[] {
  if (!pattern.includes("*")) {
    const abs = path.join(root, pattern);
    return fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory() ? [pattern] : [];
  }
  const out: string[] = [];
  try {
    for (const found of fs.globSync(pattern, { cwd: root })) {
      const norm = found.replaceAll("\\", "/").replace(/\/+$/, "");
      if (!norm || norm.startsWith("..")) continue;
      if (fs.statSync(path.join(root, norm), { throwIfNoEntry: false })?.isDirectory()) out.push(norm);
    }
  } catch { /* ignore invalid glob */ }
  return out;
}

function parseGradleModules(root: string): string[] {
  const modules: string[] = [];
  for (const name of ["settings.gradle.kts", "settings.gradle"]) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    try {
      const text = fs.readFileSync(file, "utf8");
      for (const callMatch of text.matchAll(/\binclude\s*(?:\(([^)]*)\)|([^\r\n]+))/g)) {
        const argList = callMatch[1] ?? callMatch[2] ?? "";
        for (const strMatch of argList.matchAll(/["']([^"']+)["']/g)) {
          const raw = strMatch[1]!.trim().replace(/^:+/, "").replaceAll(":", "/");
          if (raw && !raw.startsWith("..")) modules.push(raw);
        }
      }
    } catch { /* ignore */ }
  }
  return modules;
}

/** Collect root + spec-owner directories + workspace & polyglot project dirs inside `root` without their own spec tree. */
export function discoverCodeDirs(root: string): string[] {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  const config = loadConfig(resolvedRoot);
  const specDir = config.spec.dir;
  const dirs = new Set<string>(codeDirs(resolvedRoot));

  const tryAdd = (dirPath: string) => {
    const abs = path.isAbsolute(dirPath) ? dirPath : path.join(resolvedRoot, dirPath);
    if (!fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) return;
    let real: string;
    try { real = fs.realpathSync(abs); } catch { return; }
    const rel = path.relative(resolvedRoot, real).split(path.sep).join("/");
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return;
    if (fs.existsSync(path.join(real, specDir))) return;
    dirs.add(`${rel}/`);
  };

  for (const ownerDir of Object.values(config.spec.owners)) {
    tryAdd(ownerDir);
  }

  try {
    for (const { directory } of workspacePackages(resolvedRoot)) {
      tryAdd(directory);
    }
  } catch {
    // Missing or unreadable workspace package manifests fall back to standard codeDirs.
  }

  for (const rel of readPnpmWorkspaceDirs(resolvedRoot) ?? []) {
    const abs = path.join(resolvedRoot, rel);
    if (fs.existsSync(path.join(abs, "package.json"))) {
      tryAdd(abs);
    }
  }

  const cargoToml = path.join(resolvedRoot, "Cargo.toml");
  if (fs.existsSync(cargoToml)) {
    try {
      const text = fs.readFileSync(cargoToml, "utf8");
      for (const pat of parseTomlMembers(text, /^\[workspace\]$/i, "members")) {
        for (const member of expandDirGlob(resolvedRoot, pat)) tryAdd(member);
      }
    } catch { /* ignore */ }
  }

  const pyprojectToml = path.join(resolvedRoot, "pyproject.toml");
  if (fs.existsSync(pyprojectToml)) {
    try {
      const text = fs.readFileSync(pyprojectToml, "utf8");
      for (const pat of [
        ...parseTomlMembers(text, /^\[tool\.uv\.workspace\]$/i, "members"),
        ...parseTomlMembers(text, /^\[tool\.hatch\.build\.targets\.wheel\]$/i, "packages"),
      ]) {
        for (const member of expandDirGlob(resolvedRoot, pat)) tryAdd(member);
      }
    } catch { /* ignore */ }
  }

  for (const mod of parseGradleModules(resolvedRoot)) {
    tryAdd(mod);
  }

  try {
    for (const entry of fs.readdirSync(resolvedRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || UNREAD.test(entry.name) || SKIP_DISCOVERY_ROOT_DIRS.has(entry.name) || entry.name === specDir) {
        continue;
      }
      const childAbs = path.join(resolvedRoot, entry.name);
      if (POLYGLOT_PROJECT_MANIFESTS.some((m) => fs.existsSync(path.join(childAbs, m)))) {
        tryAdd(childAbs);
      }
    }
  } catch { /* ignore */ }

  return [...dirs].sort();
}

function transitiveImportedSpecs(spec: Spec, byName: Map<string, Spec>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const visit = (current: Spec) => {
    for (const depName of [...current.imports, ...current.kinds.map((k) => k.module)]) {
      const dep = byName.get(depName);
      if (!dep || seen.has(dep.file)) continue;
      seen.add(dep.file);
      out.push(dep.file);
      visit(dep);
    }
  };
  visit(spec);
  return out.sort();
}

function indexCitations(rows: readonly Citation[]): Map<string, Set<string>> {
  const byTarget = new Map<string, Set<string>>();
  for (const row of rows) {
    const colon = row.at.lastIndexOf(":");
    const file = (colon > 0 ? row.at.slice(0, colon) : row.at).replaceAll("\\", "/");
    const key = `${row.spec}\0${row.heading}`;
    let files = byTarget.get(key);
    if (!files) {
      files = new Set();
      byTarget.set(key, files);
    }
    files.add(file);
  }
  return byTarget;
}

export interface DiscoverStoriesOptions {
  /** Optional pre-parsed specs to avoid reparsing `spec/**\/*.md` twice. */
  specs?: readonly Spec[];
  /** Optional pre-scanned citations to avoid re-reading code files twice. */
  citations?: readonly Citation[];
}

/** Spec-only story metadata (before joining with citing `src/`, `test/`, and `qa/` files). */
export type QaStorySpecBase = Omit<QaStory, "srcFiles" | "testFiles" | "qaFiles" | "coverage">;

/** Extract deterministic spec-only story records from parsed specs (sorted by `spec.file` before slug disambiguation). */
export function extractStoriesFromSpecs(root: string, specs: readonly Spec[]): QaStorySpecBase[] {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  if (!specs.length) return [];
  const orderedSpecs = [...specs].sort((a, b) => a.file.localeCompare(b.file));
  const byName = new Map(orderedSpecs.map((spec) => [spec.name, spec]));
  const emittedSlugs = new Set<string>();
  const stories: QaStorySpecBase[] = [];

  for (const spec of orderedSpecs) {
    if (isStd(spec.file) || isKind(spec)) continue;
    const specOwner = owner(resolvedRoot, spec.file);
    const importedSpecs = transitiveImportedSpecs(spec, byName);

    for (const story of spec.stories) {
      if (!STORY_HEADING.test(story.title)) continue;
      const storyRules = spec.rules.filter((rule) => rule.story === story.title);

      const baseSlug = slugifyStory(spec.file, story.title);
      let slug = baseSlug;
      if (emittedSlugs.has(slug)) {
        let suffix = 2;
        while (emittedSlugs.has(`${baseSlug}-${suffix}`)) suffix += 1;
        slug = `${baseSlug}-${suffix}`;
      }
      emittedSlugs.add(slug);

      stories.push({
        id: `${spec.file}, "${story.title}"`,
        slug,
        spec: spec.file,
        specName: spec.name,
        ...(specOwner ? { owner: specOwner } : {}),
        title: story.title,
        line: story.line,
        prose: story.prose,
        rules: storyRules,
        importedSpecs,
      });
    }
  }

  return stories.sort((a, b) => a.spec.localeCompare(b.spec) || a.line - b.line);
}

/** Join spec-only story metadata with scanned citations into full `QaStory` records. */
export function attachCitationsToStories(
  baseStories: readonly QaStorySpecBase[],
  rows: readonly Citation[],
  dirs?: readonly string[],
  root?: string,
): QaStory[] {
  const citedByTarget = indexCitations(rows);
  return baseStories.map((story) => {
    const citingFiles = new Set<string>();
    const collect = (targetHeading: string) => {
      const files = citedByTarget.get(`${story.spec}\0${targetHeading}`);
      if (files) for (const file of files) citingFiles.add(file);
    };
    collect(story.title);
    for (const rule of story.rules) collect(heading(rule));

    const srcFiles: string[] = [];
    const testFiles: string[] = [];
    const qaFiles: string[] = [];

    for (const file of [...citingFiles].sort()) {
      const qa = isQaPath(file);
      const test = isRunnableTestPath(file, dirs, root);
      if (qa) qaFiles.push(file);
      if (test) testFiles.push(file);
      if (!qa && !test) srcFiles.push(file);
    }

    return {
      ...story,
      srcFiles,
      testFiles,
      qaFiles,
      coverage: testFiles.length > 0 || qaFiles.length > 0 ? "covered" : "uncovered",
    };
  });
}

/**
 * Discover every `## Story:` heading across `spec/**\/*.md` and join it with all
 * citing source, test, and QA files across the root and monorepo workspace packages.
 */
export function discoverStories(root: string, options: DiscoverStoriesOptions = {}): QaStory[] {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  const specs = options.specs ?? (specFiles(resolvedRoot).length ? readSpecs(resolvedRoot) : []);
  if (!specs.length) return [];
  const baseStories = extractStoriesFromSpecs(resolvedRoot, specs);
  const dirs = discoverCodeDirs(resolvedRoot);
  const rows = options.citations ?? citations(resolvedRoot, dirs);
  return attachCitationsToStories(baseStories, rows, dirs, resolvedRoot);
}

/** Match stories by exact `id`, `slug`, `title`, or case-insensitive substring query. */
export function findStories(stories: readonly QaStory[], query: string): QaStory[] {
  const needle = query.trim();
  if (!needle) return [...stories];

  const exactId = stories.filter((story) => story.id === needle);
  if (exactId.length) return exactId;

  const exactSlug = stories.filter((story) => story.slug === needle);
  if (exactSlug.length) return exactSlug;

  const exactTitle = stories.filter((story) => story.title.toLowerCase() === needle.toLowerCase());
  if (exactTitle.length) return exactTitle;

  const lower = needle.toLowerCase();
  return stories.filter((story) =>
    story.id.toLowerCase().includes(lower)
    || story.slug.toLowerCase().includes(lower)
    || story.title.toLowerCase().includes(lower)
    || story.spec.toLowerCase().includes(lower));
}
