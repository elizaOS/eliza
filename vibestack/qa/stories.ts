import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { heading, isKind, isStd, readSpecs, specFiles, type Rule, type Spec } from "../parse.ts";
import { citations, codeDirs, isTestFile, owner, workspacePackages, type Citation } from "../util.ts";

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
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[^/.]+$/;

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

function stripLeadingCodeDir(file: string): string {
  return file.replace(/^(?:(?:apps|packages)\/[^/]+\/)/, "");
}

function isQaPath(file: string): boolean {
  return QA_FILE_PATTERN.test(file);
}

function isRunnableTestPath(file: string): boolean {
  const local = stripLeadingCodeDir(file);
  if (isTestFile(local)) return true;
  if (/(?:^|\/)test\/drivers\//.test(file)) return false;
  return TEST_FILE_PATTERN.test(local);
}

/** Collect root + spec-owner directories + workspace packages inside `root` without their own spec tree. */
export function discoverCodeDirs(root: string): string[] {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  const specDir = loadConfig(resolvedRoot).spec.dir;
  const dirs = new Set<string>(codeDirs(resolvedRoot));

  try {
    for (const { directory } of workspacePackages(resolvedRoot)) {
      const rel = path.relative(resolvedRoot, directory).split(path.sep).join("/");
      if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      if (fs.existsSync(path.join(directory, specDir))) continue;
      dirs.add(`${rel}/`);
    }
  } catch {
    // Missing or unreadable workspace package manifests fall back to standard codeDirs.
  }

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
  const usedSlugs = new Map<string, number>();
  const stories: QaStorySpecBase[] = [];

  for (const spec of orderedSpecs) {
    if (isStd(spec.file) || isKind(spec)) continue;
    const specOwner = owner(resolvedRoot, spec.file);
    const importedSpecs = transitiveImportedSpecs(spec, byName);

    for (const story of spec.stories) {
      if (!STORY_HEADING.test(story.title)) continue;
      const storyRules = spec.rules.filter((rule) => rule.story === story.title);

      const baseSlug = slugifyStory(spec.file, story.title);
      const count = usedSlugs.get(baseSlug) ?? 0;
      usedSlugs.set(baseSlug, count + 1);
      const slug = count === 0 ? baseSlug : `${baseSlug}-${count + 1}`;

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
      const test = isRunnableTestPath(file);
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
  const rows = options.citations ?? citations(resolvedRoot, discoverCodeDirs(resolvedRoot));
  return attachCitationsToStories(baseStories, rows);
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
