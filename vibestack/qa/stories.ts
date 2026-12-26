import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { configuredPolyglotDrivers, polyglotTestCitationLines, rustInlineCitationLines, typeScriptTestCitations } from "../testing/check.ts";
import { isPrototype, readStoryMarkup, type StoryBinding, type StoryMarkup } from "./markup.ts";
import { isRecord, loadConfig, ownerConfigFor } from "../config.ts";
import { readPnpmWorkspaceDirs } from "../emulate/registry.ts";
import { heading, isKind, isStd, readSpecs, specFiles, type Rule, type Spec } from "../parse.ts";
import { citationKey, citations, citationTargets, codeDirOf, codeDirs, companions, isTestFile, jvmSource, owner, parseTomlStringArray, scanRustTestFns, UNREAD, workspacePackages, type Citation } from "../util.ts";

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
  /** Citing test files discoverable by a runner (POSIX paths relative to root). */
  testFiles: string[];
  /** Citing QA/E2E/flow files (POSIX paths relative to root). */
  qaFiles: string[];
  citationHeadings: string[];
  bindings: StoryBinding[];
  prototypeFiles: string[];
  uiFiles: string[];
  journeyFiles: string[];
  supportFiles: string[];
  driverFiles: string[];
  traceFiles: string[];
  coverage: StoryCoverage;
}

const STORY_HEADING = /^Story:\s*/i;
const QA_FILE_PATTERN = /(?:^|\/)(?:qa|e2e|capture)\/|(?:\.qa(?:\.test)?|\.flow)\.[^/.]+$/;
const RUST_TEST_FILE_PATTERN = /(?:^|\/)tests\/.*\.rs$|_test\.rs$/;
const DRIVER_FILE_PATTERN = /(?:^|\/)driver_[^/]+\.(?:rs|py)$/;
const PYTHON_TEST_FILE_PATTERN = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/;
const SOLIDITY_TEST_FILE_PATTERN = /\.t\.sol$/;
const SOLIDITY_GENERATED_BASE_PATTERN = /(?:^|\/)test\/gen\/[^/]*ConformanceBase\.t\.sol$/;
const SWIFT_TEST_FILE_PATTERN = /Tests?\.swift$/;
const JVM_TEST_FILE_PATTERN = /Tests?\.(?:kt|java)$/;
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
    return scanRustTestFns(text.split(/\r?\n/)).length > 0;
  } catch {
    return false;
  }
}

export function isRunnableTestPath(file: string, dirs?: readonly string[], root?: string): boolean {
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//, "");
  if (/(?:^|\/)(?:tests?\/drivers|generated\/stories|src\/bin\/driver[^/]*)\//.test(normalized)) return false;
  if (DRIVER_FILE_PATTERN.test(normalized)) return false;
  if (SOLIDITY_GENERATED_BASE_PATTERN.test(normalized)) return false;

  const local = stripLeadingCodeDir(normalized, dirs);
  if (JVM_TEST_FILE_PATTERN.test(local)) return root ? !!gradleTarget(root, normalized) : /(?:^|\/)src\/test\//.test(normalized);
  if (isTestFile(local)) return true;
  if (RUST_TEST_FILE_PATTERN.test(local)) return true;
  if (PYTHON_TEST_FILE_PATTERN.test(local)) return true;
  if (SOLIDITY_TEST_FILE_PATTERN.test(local)) return true;
  if (SWIFT_TEST_FILE_PATTERN.test(local)) return true;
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
      for (const callMatch of text.matchAll(/^\s*include\s*(?:\(([^)]*)\)|([^\r\n]+))/gm)) {
        const argList = (callMatch[1] ?? callMatch[2] ?? "").replace(/\/\/[^\n]*/g, "");
        for (const strMatch of argList.matchAll(/["']([^"']+)["']/g)) {
          const raw = strMatch[1]!.trim().replace(/^:+/, "").replaceAll(":", "/");
          if (raw.split("/").every((part) => /^[\w-][\w.-]*$/.test(part))) modules.push(raw);
        }
      }
    } catch { /* ignore */ }
  }
  return modules;
}

function gradlePluginIds(root: string, catalog: string) {
  const ids = new Map<string, string>();
  try {
    const file = fs.realpathSync(catalog);
    const rel = path.relative(fs.realpathSync(root), file);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return ids;
    const { plugins } = parseToml(fs.readFileSync(file, "utf8"));
    if (!isRecord(plugins)) return ids;
    for (const [alias, value] of Object.entries(plugins)) {
      const id = typeof value === "string" ? value.split(":")[0] : isRecord(value) ? value.id : undefined;
      if (typeof id === "string" && id) ids.set("libs.plugins." + alias.replace(/[_.-]/g, "."), id);
    }
  } catch { return ids; }
  return ids;
}

export function gradleTarget(root: string, file: string) {
  const match = /^(?:(.*)\/)?src\/test\/(?:java|kotlin)\/.*Tests?\.(?:java|kt)$/.exec(file);
  if (!match) return;
  const moduleDir = path.resolve(root, match[1] ?? "");
  if (path.relative(root, moduleDir).startsWith("..")) return;
  const has = (dir: string, name: string) => fs.existsSync(path.join(dir, name));
  const build = ["build.gradle.kts", "build.gradle"].find((name) => has(moduleDir, name));
  if (!build) return;
  for (let dir = moduleDir;; dir = path.dirname(dir)) {
    const module = path.relative(dir, moduleDir).split(path.sep).join("/");
    const settings = has(dir, "settings.gradle") || has(dir, "settings.gradle.kts");
    if (settings || (!module && (dir === root || has(dir, "gradlew") || has(dir, "gradlew.bat")))) {
      if (module && !parseGradleModules(dir).includes(module)) return;
      const script = fs.readFileSync(path.join(moduleDir, build), "utf8");
      const { code } = jvmSource(script);
      const applied = (index: number) => code[index] !== " " && !/^[^\n;}]*\bapply\b\s*\(?\s*false\b/.test(code.slice(index));
      let android = [...script.matchAll(/\b(?:id\s*\(?|apply\s*\(?\s*plugin\s*[:=])\s*["']com\.android\.(?:application|library)["']/g)]
        .some(({ index }) => applied(index));
      const catalog = path.join(dir, "gradle", "libs.versions.toml");
      let ids: Map<string, string> | undefined;
      let unresolvedAlias = false;
      for (const alias of code.matchAll(/\balias(?:\s*\(([^)]*)\)|[ \t]+([\w.]+))/g)) {
        if (!applied(alias.index)) continue;
        ids ??= gradlePluginIds(root, catalog);
        const id = ids.get((alias[1] ?? alias[2]!).trim());
        if (!id) unresolvedAlias = true;
        if (id === "com.android.application" || id === "com.android.library") android = true;
      }
      const name = android ? "testDebugUnitTest" : "test";
      const task = (module ? ":" + module.replaceAll("/", ":") : "") + ":" + name;
      return { dir, moduleDir, task, catalog, unresolvedAlias, reportDir: path.join(moduleDir, "build", "test-results", name) };
    }
    if (dir === root || dir === path.dirname(dir)) return;
  }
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

  for (const dir of new Set(["", ...dirs])) {
    const project = path.join(resolvedRoot, dir);
    for (const mod of parseGradleModules(project)) tryAdd(path.join(project, mod));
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
    const key = citationKey(row);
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
  markup?: StoryMarkup;
}

/** Spec-only story metadata (before joining with citing `src/`, `test/`, and `qa/` files). */
export type QaStorySpecBase = Omit<QaStory, "srcFiles" | "testFiles" | "qaFiles" | "coverage" | "bindings" | "prototypeFiles" | "uiFiles" | "journeyFiles" | "supportFiles" | "driverFiles" | "traceFiles">;

/** Extract deterministic spec-only story records from parsed specs (sorted by `spec.file` before slug disambiguation). */
export function extractStoriesFromSpecs(root: string, specs: readonly Spec[]): QaStorySpecBase[] {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  if (!specs.length) return [];
  const orderedSpecs = [...specs].sort((a, b) => a.file.localeCompare(b.file));
  const byName = new Map(orderedSpecs.map((spec) => [spec.name, spec]));
  const targets = citationTargets(specs);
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
        citationHeadings: [story.title, ...storyRules.flatMap((rule) => [heading(rule), rule.key])]
          .filter((title) => targets.get(spec.file + "\0" + title)?.length === 1),
        importedSpecs,
      });
    }
  }

  return stories.sort((a, b) => a.spec.localeCompare(b.spec) || a.line - b.line);
}

function conformanceFiles(root: string | undefined, stories: readonly QaStorySpecBase[]) {
  const byModule = new Map<string, { driverFiles: string[]; traceFiles: string[] }>();
  const drivers = new Set<string>();
  if (root) for (const { specName, owner, spec } of stories) {
    if (byModule.has(specName)) continue;
    const driverFiles: string[] = [];
    const traceFiles: string[] = [];
    for (const location of [owner ?? "", ...companions(root, spec)]) {
      const dir = location ? location + "/" : "";
      const base = path.join(root, dir);
      const cfg = ownerConfigFor(root, dir);
      const command = cfg.drivers[specName];
      if (command) for (const file of configuredPolyglotDrivers(base, { ...cfg, drivers: { [specName]: command } })) {
        driverFiles.push(dir + file);
      }
      const local = "test/drivers/" + specName + ".ts";
      if (fs.statSync(path.join(base, local), { throwIfNoEntry: false })?.isFile()) driverFiles.push(dir + local);
      const traces = path.join(base, "test/traces");
      if (fs.existsSync(traces)) for (const file of fs.readdirSync(traces)) {
        if (file.startsWith(specName + ".") && file.endsWith(".jsonl")) traceFiles.push(dir + "test/traces/" + file);
      }
    }
    for (const file of driverFiles) drivers.add(file);
    byModule.set(specName, { driverFiles: driverFiles.sort(), traceFiles: traceFiles.sort() });
  }
  return { byModule, drivers };
}

export function classifyCitations(rows: readonly Citation[], dirs?: readonly string[], root?: string, drivers: ReadonlySet<string> = new Set()) {
  const specDir = root ? loadConfig(root).spec.dir : "spec";
  const matches = new Map<string, (row: Citation, line: number) => boolean>();
  const inline = new Map<string, ReadonlySet<number>>();
  const test = new Map<string, boolean>();
  const active: Citation[] = [];
  const source: Citation[] = [];
  const cases: Citation[] = [];
  const support: Citation[] = [];
  const flows: Citation[] = [];
  for (const row of rows) {
    const at = row.at.lastIndexOf(":");
    const file = row.at.slice(0, at);
    const line = Number(row.at.slice(at + 1));
    if (drivers.has(file)) { support.push(row); continue; }
    const local = stripLeadingCodeDir(file, dirs);
    if (!test.has(file)) test.set(file, isRunnableTestPath(file, dirs, JVM_TEST_FILE_PATTERN.test(file) ? root : undefined));
    const qa = isQaPath(file);
    if (qa) flows.push(row);
    if (root && file.endsWith(".rs") && !isTestFile(local) && !isSupportFile(file)) {
      let spans = inline.get(file);
      if (!spans) {
        spans = rustInlineCitationLines(path.join(root, file), local, specDir);
        inline.set(file, spans);
      }
      if (!spans.has(line)) {
        if (!qa) source.push(row);
        continue;
      }
    } else if (!test.get(file)) {
      if (!qa) (isSupportFile(file) ? support : source).push(row);
      continue;
    }
    cases.push(row);
    if (!root || !/\.(?:rs|py|kt|java|[cm]?[jt]sx?|vibex?)$/.test(file)) {
      active.push(row);
      continue;
    }
    let matchesTest = matches.get(file);
    if (!matchesTest) {
      const absolute = path.join(root, file);
      if (/\.(rs|py|kt|java)$/.test(file)) {
        const evidence = polyglotTestCitationLines(absolute, local, specDir);
        matchesTest = (_, line) => evidence.has(line);
      } else {
        const key = (c: Citation) => c.at.slice(c.at.lastIndexOf(":")) + "\0" + citationKey(c);
        const evidence = new Set(typeScriptTestCitations(absolute, local, specDir).map(key));
        matchesTest = (row) => evidence.has(key(row));
      }
      matches.set(file, matchesTest);
    }
    if (matchesTest(row, line)) active.push(row);
  }
  return { source, cases, active, flows, support };
}

/** Join spec-only story metadata with scanned citations into full `QaStory` records. */
export function attachCitationsToStories(
  baseStories: readonly QaStorySpecBase[],
  rows: readonly Citation[],
  dirs?: readonly string[],
  root?: string,
  markup = root ? readStoryMarkup(root, dirs ?? discoverCodeDirs(root)) : { bindings: [], errors: [] },
): QaStory[] {
  const { byModule, drivers } = conformanceFiles(root, baseStories);
  const { source, cases, active, flows, support } = classifyCitations(rows, dirs, root, drivers);
  const indices = [source, cases, active, flows, support].map(indexCitations);
  const aliases = new Map<string, Set<string>>();
  if (rows.some((row) => row.literalHeading)) {
    const targets = new Set(baseStories.flatMap((story) => story.citationHeadings.map((name) => story.spec + "\0" + name)));
    for (const row of rows) {
      if (!row.literalHeading || targets.has(citationKey(row))) continue;
      const key = row.spec + "\0" + row.heading;
      const spellings = aliases.get(key) ?? new Set<string>();
      spellings.add(row.literalHeading);
      aliases.set(key, spellings);
    }
  }
  const links = new Map<string, StoryBinding[]>();
  for (const mark of markup.bindings) {
    const list = links.get(mark.id) ?? [];
    list.push(mark);
    links.set(mark.id, list);
  }
  return baseStories.map((story) => {
    const citationHeadings = aliases.size ? story.citationHeadings.flatMap((name) =>
      [name, ...aliases.get(story.spec + "\0" + name) ?? []]) : story.citationHeadings;
    const targets = citationHeadings.map((name) => story.spec + "\0" + name);
    const [srcFiles, testFiles, journeyFiles, qaFiles, supportFiles] = indices.map((index) => {
      const files = new Set<string>();
      for (const key of targets) for (const file of index.get(key) ?? []) files.add(file);
      return [...files].sort();
    });
    const bindings = links.get(story.id) ?? [];
    const files = [...new Set(bindings.map((mark) => mark.file))].sort();
    return {
      ...story,
      citationHeadings,
      bindings,
      ...byModule.get(story.specName) ?? { driverFiles: [], traceFiles: [] },
      prototypeFiles: files.filter(isPrototype),
      uiFiles: files.filter((file) => !isPrototype(file)),
      srcFiles, testFiles, journeyFiles, qaFiles, supportFiles,
      coverage: journeyFiles.length ? "covered" : "uncovered",
    };
  });
}

function isSupportFile(file: string) {
  return /(?:^|\/)(?:src\/bin\/driver[^/]*|tests?|androidTest|__tests__|emulators|fixtures|prototype|drivers|generated|gen)\/|(?:^|\/)(?:driver(?:_[^/]+)?|bombadil)\.[^/]+$/.test(file);
}

export function ruleCodeWritten(value: string): boolean {
  return value.replace(/(?:\p{Cc}|\p{Cf}|\p{Cs}|\p{Co}|\p{Cn}|\p{M}|\p{Default_Ignorable_Code_Point}|[\u11a7\u11ff\u{16fe4}]|[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u180f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\ufffc\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}])/gu, "").trim().length > 0;
}

export function storyLinkProblems(root: string, stories: readonly QaStory[], markup: StoryMarkup, auditAll = false, invalid = new Set<string>()): string[] {
  const problems = [...markup.errors];
  const report = (id: string, message: string) => {
    invalid.add(id);
    problems.push(message);
  };
  const byId = new Map(stories.map((story) => [story.id, story]));
  for (const { file, line, id, quint } of markup.bindings) {
    const story = byId.get(id);
    const at = file + ":" + line;
    if (!story) {
      problems.push(at + " data-story must name one exact Story heading. Unknown link " + JSON.stringify(id));
      continue;
    }
    if (quint !== undefined && !story.rules.some((rule) => rule.defs.includes(quint))) {
      report(id, at + " data-quint " + JSON.stringify(quint) + " is not defined under " + id + ". Choose " + story.rules.flatMap((rule) => rule.defs).join(", "));
    }
  }
  for (const story of stories) {
    if (story.bindings.length === 0 && (!auditAll || (!story.srcFiles.length && !story.testFiles.length))) continue;
    const at = story.spec + ":" + story.line + " " + story.title;
    if (story.rules.length === 0 || story.rules.some((rule) => !ruleCodeWritten(rule.code))) report(story.id, at + " needs rules with Quint");
    const cfg = ownerConfigFor(root, story.owner ? story.owner + "/" : "");
    if (cfg.lang === "specs-only") continue;
    if (!story.srcFiles.length) report(story.id, at + " cite " + story.id + " in the implementation");
    if (!story.journeyFiles.length) report(story.id, at + " exercise the shell in an active test citing " + story.id);
    const prototype = new Set<string>();
    const ui = new Set<string>();
    for (const mark of story.bindings) {
      if (mark.quint) (isPrototype(mark.file) ? prototype : ui).add(mark.quint);
    }
    const needsUi = cfg.explore?.page || markup.hiddenUi?.has(story.id) || story.srcFiles.some((file) => /\.(?:[jt]sx|vibex)$/.test(file));
    for (const { file, line, quint } of story.bindings) {
      const location = file + ":" + line;
      if (isPrototype(file)) {
        if (!story.uiFiles.length && needsUi) {
          report(story.id, location + " add matching data-story" + (quint ? " and data-quint" : "") + " to the rendered interface for " + story.id);
        } else if (story.uiFiles.length && quint && !ui.has(quint)) {
          report(story.id, location + " match data-quint " + quint + " in " + story.uiFiles.join(", "));
        }
      } else if (story.prototypeFiles.length && quint && !prototype.has(quint)) {
        report(story.id, location + " match data-quint " + quint + " in the prototype for " + story.id + " (" + story.prototypeFiles.join(", ") + ")");
      }
    }
  }
  return problems;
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
  return attachCitationsToStories(baseStories, rows, dirs, resolvedRoot, options.markup);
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
