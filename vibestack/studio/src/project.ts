// What Studio reads of a project, through the tools' own synchronous API, and the
// Node edges Effect has no service for. Everything that runs, writes or serves is ./server.vibe's.
// README, "Studio".
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { trusted } from "vibelang-runtime";
import { isExcludedSpecPath, loadConfig } from "../../config.ts";
import type { Result } from "../../pipeline.ts";
import { escapeRegex, onPath, parseCommandString, type ParsedCommand } from "../../run.ts";
import { vibestackCommand } from "../../skill-links.ts";
import { isStd, parseSpec, readSpecs, specFiles, specName } from "../../parse.ts";
import { classifyCitations } from "../../qa/stories.ts";
import { citationLookup, ledgerFile, pending, pendingContracts, pendingKey, pendingSpecs, type Lock, type Pending, type ReviewSpec } from "../../review.ts";
import { appScript as scriptOfApp, citations, codeDirs, filesUnder, packageCode, packageScripts, projectRoot, servedAt, short, writeWhole, type Citation } from "../../util.ts";
import type { Session, Verdict } from "../gen/index.ts";
import type { Outline } from "../gen/outline.ts";
import { manifestOf, nodesOf, type Ids, type Manifest } from "./doc.ts";
import { graphOfSpec, specDirOf, type SpecModelGraph } from "./graph.ts";
import { outlineOf, specOrder } from "./markdown.ts";
import { closePreview, ensurePreview, hasReactOwner, readStudioConfig, type PreviewInfo, type StudioOverrides } from "./preview.ts";
export { hasReactOwner, readStudioConfig, type StudioOverrides };
import type { ComponentIndex } from "../../stories/emit.ts";

const EXT = path.extname(import.meta.filename);
const BUNDLED = EXT !== ".ts";
/** The studio package directory (vibestack/studio/ from source, or package root when bundled). */
export const STUDIO_ROOT = path.resolve(import.meta.dirname, "..");
/** The monorepo root directory, when developing inside the monorepo. */
export const REPO_ROOT = path.resolve(STUDIO_ROOT, "..", "..");
/** The monorepo core toolchain source directory, when developing inside the monorepo. */
export const TOOLS = path.resolve(STUDIO_ROOT, "..");
/** The page, as built by ../vite.config.ts: dist/page/ beside dist/server.mjs when bundled, or ../dist/page/ from src/. */
export const PUBLIC = BUNDLED ? path.join(import.meta.dirname, "page") : path.join(STUDIO_ROOT, "dist", "page");
/** This Node, to run local scripts with. */
export const NODE = process.execPath;

const SPEC_BIN = process.platform === "win32" ? "spec.cmd" : "spec";
const VIBESTACK_BIN = process.platform === "win32" ? "vibestack.cmd" : "vibestack";
const VIBESTACK_RELEASE_TARBALL = "https://github.com/lalalune/vibestack/releases/latest/download/vibestack.tgz";

export interface SpecCommandOptions {
  readonly includeMonorepoSibling?: boolean;
  readonly resolveOnPath?: (name: string) => string | undefined;
}

/**
 * Resolve the target project's `spec` command in priority order:
 * 1. Target project's `node_modules/.bin/{spec,vibestack}`
 * 2. Target project's vendored `vibestack/spec.ts`
 * 3. Target project's or monorepo sibling `packages/vibestack/{dist/spec.js,src/spec.ts}`
 * 4. Global `vibestack` on `PATH` (for standalone non-Node repos)
 * 5. Fallback `pnpm dlx --package=<GitHub Release tarball> vibestack`
 * @throws {never}
 */
export function specCommand(root: string, args: string[], options?: SpecCommandOptions): [string, string[]] {
  for (const binName of [SPEC_BIN, VIBESTACK_BIN]) {
    const localBin = path.join(root, "node_modules", ".bin", binName);
    if (fs.existsSync(localBin)) return [localBin, args];
  }

  const vendored = path.join(root, "vibestack", "spec.ts");
  if (fs.existsSync(vendored)) return [NODE, [vendored, ...args]];

  const localPackageCandidates = BUNDLED
    ? [
        path.join(root, "packages", "vibestack", "dist", "spec.js"),
        path.join(root, "packages", "vibestack", "src", "spec.ts"),
      ]
    : [
        path.join(root, "packages", "vibestack", "src", "spec.ts"),
        path.join(root, "packages", "vibestack", "dist", "spec.js"),
      ];
  const monorepoSiblingCandidates = options?.includeMonorepoSibling === false
    ? []
    : BUNDLED
      ? [
          path.resolve(STUDIO_ROOT, "..", "..", "dist", "spec.js"),
          path.resolve(STUDIO_ROOT, "..", "spec.ts"),
        ]
      : [
          path.resolve(STUDIO_ROOT, "..", "spec.ts"),
          path.resolve(STUDIO_ROOT, "..", "..", "dist", "spec.js"),
        ];
  const sibling = [...localPackageCandidates, ...monorepoSiblingCandidates].find((file) => fs.existsSync(file));
  if (sibling) return [NODE, [sibling, ...args]];

  const globalBin = (options?.resolveOnPath ?? onPath)("vibestack");
  if (globalBin) return [globalBin, args];

  return ["pnpm", ["dlx", `--package=${VIBESTACK_RELEASE_TARBALL}`, "vibestack", ...args]];
}

/** @throws {never} */
export const createServer = () => http.createServer();
/** The directory and arguments Studio was started with. @throws {never} */
export const commandLine = () => ({ cwd: process.cwd(), args: process.argv.slice(2) });
/** @throws {never} */
export const interactive = () => process.stdout.isTTY === true;
/** The program that opens a URL in the browser. @throws {never} */
export const opener = () => (process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open");
/** Launch the OS browser opener detached so it outlives any request or startup scope. @throws {never} */
export function openBrowser(url: string): void {
  try {
    const child = spawn(opener(), [url], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Ignore missing OS browser opener.
  }
}
/** The program that says whether another is on the PATH. @throws {never} */
export const finder = () => (process.platform === "win32" ? "where" : "which");

export interface SpecTreeWatcher {
  /** @throws {never} */
  sync(): void;
  /** @throws {never} */
  close(): void;
}

function collectSpecDirs(specDir: string): string[] {
  const dirs: string[] = [];
  const walk = (dir: string) => {
    dirs.push(dir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name));
    }
  };
  if (fs.existsSync(specDir)) walk(specDir);
  return dirs;
}

function specFileId(file: string): string | undefined {
  try {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return stat?.isFile() ? `${stat.dev}:${stat.ino}` : undefined;
  } catch { return undefined; }
}

function specDirVersion(dir: string): { id: string; version: string } | undefined {
  try {
    const stat = fs.statSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isDirectory()) return undefined;
    const id = `${stat.dev}:${stat.ino}`;
    return { id, version: `${id}:${stat.mtimeNs}:${stat.ctimeNs}` };
  } catch { return undefined; }
}

/**
 * Watch `spec/` without full-tree polling or Linux Node `recursive_watch`: combines per-directory
 * non-recursive `fs.watch` handles with per-file `fs.watch` handles (`kqueue` on macOS for instant
 * in-place writes) and a tiny directory-mtime check on macOS when FSEvents is unavailable.
 * @throws {never}
 */
export function watchSpecTree(root: string, onChange: () => void): SpecTreeWatcher {
  const relSpecDir = specDirOf(root);
  const specDir = path.join(root, relSpecDir);
  const dirWatchers = new Map<string, { id: string; version: string; watcher?: fs.FSWatcher }>();
  const fileWatchers = new Map<string, { id: string; watcher: fs.FSWatcher }>();
  let dirCheckTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  const notify = (change?: { file: string; directory?: string }) => {
    if (closed) return;
    const watched = change && fileWatchers.get(change.file);
    if (!change || !watched || specFileId(change.file) !== watched.id ||
      (change.directory && specDirVersion(change.directory)?.version !== dirWatchers.get(change.directory)?.version)) sync();
    onChange();
  };

  const syncDirs = () => {
    const presentDirs = new Set<string>();
    for (const dir of collectSpecDirs(specDir)) {
      const identity = specDirVersion(dir);
      if (!identity) continue;
      presentDirs.add(dir);
      const prior = dirWatchers.get(dir);
      const entry = { ...identity, watcher: prior?.id === identity.id ? prior.watcher : undefined };
      dirWatchers.set(dir, entry);
      if (entry.watcher) continue;
      prior?.watcher?.close();
      try {
        const watcher = fs.watch(dir, { recursive: false, persistent: false }, (_, file) => {
          notify(file && path.basename(file) === file ? { file: path.join(dir, file), directory: dir } : undefined);
        });
        watcher.on("error", () => {
          const current = dirWatchers.get(dir);
          if (current?.watcher === watcher) current.watcher = undefined;
          watcher.close();
        });
        entry.watcher = watcher;
      } catch { continue; }
    }
    for (const [dir, { watcher }] of dirWatchers) {
      if (!presentDirs.has(dir)) {
        dirWatchers.delete(dir);
        watcher?.close();
      }
    }
  };

  const sync = () => {
    if (closed) return;
    syncDirs();
    const present = new Set<string>();
    let relFiles: string[];
    try {
      relFiles = fs.existsSync(specDir) ? filesUnder(root, relSpecDir) : [];
    } catch {
      relFiles = [];
    }
    for (const rel of relFiles) {
      const abs = path.join(root, rel);
      const id = specFileId(abs);
      if (!id) continue;
      present.add(abs);
      const prior = fileWatchers.get(abs);
      if (prior?.id === id) continue;
      prior?.watcher.close();
      try {
        const name = path.basename(abs);
        const watcher = fs.watch(abs, { persistent: false }, (event, file) => {
          notify(event === "change" && file === name ? { file: abs } : undefined);
        });
        watcher.on("error", () => {
          if (fileWatchers.get(abs)?.watcher === watcher) fileWatchers.delete(abs);
          watcher.close();
          notify();
        });
        fileWatchers.set(abs, { id, watcher });
      } catch {
        fileWatchers.delete(abs);
      }
    }
    for (const [abs, entry] of fileWatchers) {
      if (!present.has(abs)) {
        fileWatchers.delete(abs);
        entry.watcher.close();
      }
    }
  };

  sync();
  if (process.platform === "darwin") {
    dirCheckTimer = setInterval(() => {
      if (closed) return;
      for (const [dir, { version }] of dirWatchers) {
        if (specDirVersion(dir)?.version !== version) {
          notify();
          return;
        }
      }
    }, 1000);
    dirCheckTimer.unref();
  }
  return {
    sync,
    close() {
      closed = true;
      if (dirCheckTimer) {
        clearInterval(dirCheckTimer);
        dirCheckTimer = undefined;
      }
      for (const { watcher } of dirWatchers.values()) watcher?.close();
      dirWatchers.clear();
      for (const entry of fileWatchers.values()) entry.watcher.close();
      fileWatchers.clear();
    },
  };
}

const readJson = <T>(file: string): T | undefined => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined);

export function projectNameText(value: string | undefined): string | undefined {
  const name = (value ?? "").trim();
  return name.replace(/[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufe00-\ufe0f\u{e0100}-\u{e01ef}\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0\ufff0-\ufff8\u0000-\u001f\u007f-\u009f]/gu, "").trim().length > 0 ? name : undefined;
}

function parseTomlSectionName(file: string, section: string): string | undefined {
  if (!fs.existsSync(file)) return undefined;
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch { return undefined; }
  let inSection = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      inSection = line === `[${section}]`;
      continue;
    }
    if (!inSection) continue;
    const match = /^name\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(line);
    if (match) {
      const name = projectNameText(match[1] ?? match[2]);
      if (name) return name;
    }
  }
  return undefined;
}

export { parseCommandString, type ParsedCommand };

/** The project's name in `package.json`, `Cargo.toml`, `pyproject.toml`, `foundry.toml`, or its directory's. A trusted call. */
export const projectName = trusted((root: string) => {
  const pkgName = projectNameText(readJson<{ name?: string }>(path.join(root, "package.json"))?.name);
  if (pkgName) return pkgName;
  const cargoName = parseTomlSectionName(path.join(root, "Cargo.toml"), "package")
    ?? parseTomlSectionName(path.join(root, "Cargo.toml"), "workspace.package");
  if (cargoName) return cargoName;
  const pyName = parseTomlSectionName(path.join(root, "pyproject.toml"), "project")
    ?? parseTomlSectionName(path.join(root, "pyproject.toml"), "tool.poetry");
  if (pyName) return pyName;
  const foundryName = parseTomlSectionName(path.join(root, "foundry.toml"), "profile.default");
  if (foundryName) return foundryName;
  return path.basename(root);
}, [Error]);
/** What the last publish left for an agent to sync. A trusted call. */
export const readManifest = trusted((root: string) => readJson<Manifest>(manifestFile(root)), [Error]);
/** @throws {never} */
export const stateFile = (root: string) => path.join(root, ".studio", "state.json");
/** @throws {never} */
export const manifestFile = (root: string) => path.join(root, ".studio", "manifest.json");
/** Where a running `spec studio` says it serves. @throws {never} */
export const servingFile = (root: string) => path.join(root, ".studio", "serving.json");
/** Atomically write `.studio/serving.json`. A trusted call. */
export const writeServingFile = trusted((root: string, text: string) => writeWhole(servingFile(root), text), [Error]);

/**
 * The script or configured `studio.dev` command that runs the project's app
 * (spec/index.md, "The app can be started and stopped whenever, beside any job"):
 * `vibestack.json#studio.dev`, else `start`, or `dev` when that is not the studio; undefined when there is none. A trusted call.
 */
export const appScript = trusted((root: string) => readStudioConfig(root).dev ?? scriptOfApp(root), [Error]);

/** The parsed command spawned to run the project's app: `studio.dev` if configured, else `pnpm run <script>`. A trusted call. */
export const devCommand = trusted(function devCommand(root: string): ParsedCommand | undefined {
  const configured = readStudioConfig(root).dev;
  if (configured) return parseCommandString(configured);
  const script = scriptOfApp(root);
  return script ? { command: "pnpm", args: ["run", script], env: {} } : undefined;
}, [Error]);

/** Whether the project can be built: it has a `studio.build` command, a `build` script, or a Cargo/Foundry/Python manifest (spec/index.md, "The app is built from published specs, when no job runs"). A trusted call. */
export const buildable = trusted((root: string) => buildCommand(root) !== undefined, [Error]);

/**
 * How the project is built (spec/index.md, "The app is built from published specs, when no job runs"): `studio.build`
 * when configured, else at a workspace root every app under `apps/` with a `build` script, else the project's own
 * `build` script, else `cargo build` / `forge build` / `uv build` when those manifests exist. A trusted call.
 */
export const buildCommand = trusted(function buildCommand(root: string): ParsedCommand | undefined {
  const configured = readStudioConfig(root).build;
  if (configured) return parseCommandString(configured);
  const apps = path.join(root, "apps");
  const workspaceApps = fs.existsSync(path.join(root, "pnpm-workspace.yaml")) && fs.existsSync(apps)
    && fs.readdirSync(apps).some((name) => packageScripts(path.join(apps, name)).build);
  if (workspaceApps) return { command: "pnpm", args: ["--filter", "./apps/*", "run", "build"], env: {} };
  if (packageScripts(root).build) return { command: "pnpm", args: ["run", "build"], env: {} };
  if (fs.existsSync(path.join(root, "Cargo.toml"))) return { command: "cargo", args: ["build"], env: {} };
  if (fs.existsSync(path.join(root, "foundry.toml"))) return { command: "forge", args: ["build"], env: {} };
  if (fs.existsSync(path.join(root, "pyproject.toml"))) return { command: "uv", args: ["build"], env: {} };
  return undefined;
}, [Error]);

/** The parsed command Studio runs when checking a project: `studio.check` if configured, else `specCommand(root, ["check", "--json"])`. A trusted call. */
export const checkRunCommand = trusted(function checkRunCommand(root: string): { readonly command: ParsedCommand; readonly custom: boolean } {
  const configured = readStudioConfig(root).check;
  if (configured) {
    const parsed = parseCommandString(configured);
    if (parsed) return { command: parsed, custom: true };
  }
  const [command, args] = specCommand(root, ["check", "--json"]);
  return { command: { command, args, env: {} }, custom: false };
}, [Error]);

export { servedAt };

/** `spec studio [<directory>]`'s project: the directory, which must hold a spec tree. A trusted call. */
export const studioRoot = trusted(function studioRoot(cwd: string, directory: string): string {
  const root = projectRoot(directory, cwd);
  const dir = specDirOf(root);
  if (!fs.statSync(path.join(root, dir), { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${root}: no ${dir}/ directory; run \`${vibestackCommand("init")}\` in the project first`);
  return root;
}, [Error]);

/** Every Markdown spec in the tree, by its path from the project root. A trusted call. */
export const specTexts = trusted(function specTexts(root: string): Record<string, string> {
  return Object.fromEntries(specFiles(root).map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]));
}, [Error]);

/**
 * What the files of the spec tree the check reads (`specDirOf`) are on disk, to tell when they change: those its `spec.exclude`
 * names are not read, and without sign-off (`signsOff`) the review ledger is the check's own record; both are left out.
 * @throws {never}
 */
export function specStamp(root: string): string | undefined {
  try {
    const { spec } = loadConfig(root);
    const recorded = signsOff(root) ? undefined : path.relative(root, ledgerFile(root)).split(path.sep).join("/");
    return short(filesUnder(root, spec.dir).filter((file) => file !== recorded && !isExcludedSpecPath(file, spec)).map((file) => {
      const stat = fs.lstatSync(path.join(root, file), { bigint: true, throwIfNoEntry: false });
      return `${file} ${stat?.ino} ${stat?.ctimeNs} ${stat?.size}`;
    }).join("\n"));
  } catch {
    return undefined;
  }
}

/** The command a person or agent runs in a project to check it: `studio.check`, its own script if it can, `vibestack check` for non-Node repos, else the delegated spec command. A trusted call. */
export const checkCommand = trusted(function checkCommand(root: string): string {
  const configured = readStudioConfig(root).check;
  if (configured) return configured;
  const scripts = packageScripts(root);
  const hasSpecBin = fs.existsSync(path.join(root, "node_modules", ".bin", SPEC_BIN)) || !scripts.check?.startsWith("spec ");
  if (scripts.check && hasSpecBin) return "pnpm check";
  if (!fs.existsSync(path.join(root, "package.json"))) return "vibestack check";
  const [program, args] = specCommand(root, ["check"]);
  const shown = program === NODE ? "node" : program;
  return [shown, ...args.map((arg) => (path.isAbsolute(arg) ? path.relative(root, arg) : arg))].join(" ");
}, [Error]);

/**
 * The review ledger (`ledgerFile`) and Studio's state, as written: they belong to the tools, not the sync agent. Without
 * sign-off (`signOff`, read once before the sync) the checks the agent runs record the ledger, so it is not among them.
 * A trusted call.
 */
export const ownedFiles = trusted(function ownedFiles(root: string, { signOff }: { signOff: boolean }): Record<string, string> {
  const ledger = path.relative(root, ledgerFile(root));
  return Object.fromEntries([...(signOff && fs.existsSync(path.join(root, ledger)) ? [ledger] : []), ...filesUnder(root, ".studio")]
    .map((f) => [f, fs.readFileSync(path.join(root, f), "utf8")]));
}, [Error]);

/**
 * Whether the project signs off each review with `accept`, its `signOff` setting. A configuration that cannot be read is
 * the check's to report, and keeps the sign-off. @throws {never}
 */
export function signsOff(root: string): boolean {
  try {
    return loadConfig(root).signOff;
  } catch {
    return true;
  }
}

/**
 * What a check found, as spec/index.md's verdict. `Reviewable` is what `accept` can record: every stage but review
 * passed, every story has rules and every rule has Quint. Without sign-off the check records that itself, so what it
 * left is `Failing`. @throws {never}
 */
export function verdictOf(results: Result[], { signOff }: { signOff: boolean }): Verdict {
  const failed = results.filter((r) => !r.ok);
  if (!failed.length) return "Green";
  const canAccept = signOff && failed.every((r) => r.stage === "review" && !/story has no rules|not formalized/.test(r.detail));
  return canAccept ? "Reviewable" : "Failing";
}

/** One spec as the page shows it: its text, the hash a publish names it by, and its outline (spec/outline.md). */
export interface SpecView { file: string; module: string; hash: string; text: string; outline: Outline }
/** A story, rule, document, removed spec or contract of verified code (`pendingContracts`) waiting for sign-off, with what there is to read of it. */
export interface ReviewItem { where: string; file?: string; key?: string; status: string; prose?: string; quint?: string }
const reviewItem = (p: Pending, file?: string): ReviewItem => ({
  where: p.where, file, key: file && pendingKey(p), status: p.status + (p.note ?? ""),
  prose: p.rule?.prose ?? p.story?.prose ?? (file ? p.lines?.join("\n") : undefined), quint: p.rule?.code ?? (file ? undefined : p.lines?.join("\n")),
});

export interface ProjectTree {
  readonly root: string;
  parsed?: { texts: Record<string, string>; fileCount: number; specs: ReviewSpec[] };
  meta?: {
    componentsStamp: string;
    citationsStamp: string;
    components?: ComponentIndex;
    citations: Citation[];
    journeys: Citation[];
    citationsCheckedAt: number;
    citationsDirty: boolean;
    watchers?: fs.FSWatcher[];
  };
  graphCache?: { key: string; specs: SpecView[]; graphs: Record<string, SpecModelGraph> };
}

function stampPaths(paths: string[]): string {
  return short(paths.map((full) => {
    const stat = fs.lstatSync(full, { bigint: true, throwIfNoEntry: false });
    return `${full} ${stat?.ino} ${stat?.ctimeNs} ${stat?.size}`;
  }).join("\n"));
}

function catalogDirs(root: string): string[] {
  const dirs = new Set<string>(["."]);
  for (const d of ["apps", "packages"]) {
    const full = path.join(root, d);
    if (fs.existsSync(full)) {
      for (const n of fs.readdirSync(full)) dirs.add(`${d}/${n}`);
    }
  }
  try {
    for (const ownerDir of Object.values(loadConfig(root).spec.owners)) dirs.add(ownerDir);
  } catch { /* ignore unreadable config */ }
  return [...dirs];
}

function catalogPaths(root: string): string[] {
  return [
    path.join(root, "vibestack.json"),
    ...catalogDirs(root).map((dir) => path.join(root, dir, "generated/stories/catalog.json")),
  ];
}

function citationSourcePaths(root: string): string[] {
  return codeDirs(root).flatMap((dir) => packageCode(path.join(root, dir)).map((f) => path.join(root, dir, f)));
}

function safePendingContracts(root: string): Pending[] {
  try {
    return pendingContracts(root);
  } catch (e) {
    const code = e instanceof Error && "code" in e ? String((e as { code: unknown }).code) : "";
    if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") return [];
    throw e;
  }
}

const CITATIONS_WATCH_TTL_MS = 2000;
const MAX_CITATION_WATCH_DIRS = 128;
const SKIP_WATCH_DIRS = new Set([
  ".git", ".studio", ".spec-cache", ".cache", ".vibe", "node_modules", "gen", "dist", "build",
  "target", ".venv", "venv", "__pycache__", "out", "broadcast", ".anchor", ".build", ".gradle",
]);

function collectCodeWatchDirs(root: string): string[] | undefined {
  const seen = new Set<string>();
  const walk = (dir: string): boolean => {
    if (seen.has(dir)) return true;
    if (seen.size >= MAX_CITATION_WATCH_DIRS) return false;
    seen.add(dir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_WATCH_DIRS.has(entry.name)) continue;
      if (!walk(path.join(dir, entry.name))) return false;
    }
    return true;
  };
  for (const rel of codeDirs(root)) {
    const pkgRoot = path.join(root, rel);
    for (const sub of ["src", "test", "tests", "crates"]) {
      const target = path.join(pkgRoot, sub);
      if (fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() && !walk(target)) return undefined;
    }
  }
  for (const file of citationSourcePaths(root)) {
    const dir = path.dirname(file);
    if (!seen.has(dir)) {
      if (seen.size >= MAX_CITATION_WATCH_DIRS) return undefined;
      seen.add(dir);
    }
  }
  return [...seen];
}

function attachCitationWatchers(root: string, markDirty: () => void): fs.FSWatcher[] | undefined {
  const dirs = collectCodeWatchDirs(root);
  if (!dirs || dirs.length === 0) return undefined;
  const watchers: fs.FSWatcher[] = [];
  const onEvent = (_event: string, filename: string | Buffer | null) => {
    const name = typeof filename === "string" ? filename : filename?.toString("utf8");
    if (name && SKIP_WATCH_DIRS.has(name)) return;
    markDirty();
  };
  try {
    for (const dir of dirs) {
      const w = fs.watch(dir, { recursive: false, persistent: false }, onEvent);
      w.on("error", markDirty);
      watchers.push(w);
    }
    return watchers;
  } catch {
    for (const w of watchers) w.close();
    return undefined;
  }
}

/** Close any code-directory watchers held by a `ProjectTree`. @throws {never} */
export function closeTreeMeta(tree: ProjectTree): void {
  appMetaCache.delete(tree.root);
  const watchers = tree.meta?.watchers;
  if (!watchers) return;
  for (const w of watchers) {
    try { w.close(); } catch { continue; }
  }
  tree.meta!.watchers = undefined;
}

/** Mark cached code citations stale so the next read rescans immediately. @throws {never} */
export function markTreeCitationsDirty(tree: ProjectTree): void {
  if (tree.meta) tree.meta.citationsDirty = true;
}

/** Cached component catalog for `tree`, refreshed only when `catalog.json` stat stamps change. A trusted call. */
export const treeComponents = trusted(function treeComponents(tree: ProjectTree): ComponentIndex | undefined {
  const { root } = tree;
  const componentsStamp = stampPaths(catalogPaths(root));
  if (tree.meta && tree.meta.componentsStamp === componentsStamp) {
    return tree.meta.components;
  }
  const components = (() => { try { return componentsOf(root); } catch { return undefined; } })();
  if (tree.meta) {
    tree.meta.componentsStamp = componentsStamp;
    tree.meta.components = components;
  } else {
    tree.meta = {
      componentsStamp,
      citationsStamp: "",
      components,
      citations: [], journeys: [],
      citationsCheckedAt: 0,
      citationsDirty: true,
    };
  }
  return components;
}, [Error]);

function ensureTreeMeta(tree: ProjectTree): NonNullable<ProjectTree["meta"]> {
  const { root } = tree;
  const componentsStamp = stampPaths(catalogPaths(root));
  const prev = tree.meta;
  const components = prev && prev.componentsStamp === componentsStamp
    ? prev.components
    : (() => { try { return componentsOf(root); } catch { return undefined; } })();

  const now = Date.now();
  const canReuseCitations = Boolean(
    prev
    && prev.citationsStamp
    && !prev.citationsDirty
    && prev.watchers !== undefined
    && (now - prev.citationsCheckedAt) < CITATIONS_WATCH_TTL_MS,
  );
  if (canReuseCitations && prev) {
    prev.componentsStamp = componentsStamp;
    prev.components = components;
    return prev;
  }

  const citationsStamp = stampPaths(citationSourcePaths(root));
  const allCitations = prev && prev.citationsStamp === citationsStamp
    ? prev.citations
    : (() => { try { return citations(root); } catch { return []; } })();

  const journeys = prev && prev.citationsStamp === citationsStamp
    ? prev.journeys
    : classifyCitations(allCitations, codeDirs(root), root).active;
  const meta: NonNullable<ProjectTree["meta"]> = prev ?? {
    componentsStamp,
    citationsStamp,
    components,
    citations: allCitations, journeys,
    citationsCheckedAt: now,
    citationsDirty: false,
  };
  meta.componentsStamp = componentsStamp;
  meta.components = components;
  meta.citationsStamp = citationsStamp;
  meta.citations = allCitations;
  meta.journeys = journeys;
  meta.citationsCheckedAt = now;
  meta.citationsDirty = false;
  if (meta.watchers === undefined) {
    meta.watchers = attachCitationWatchers(root, () => { meta.citationsDirty = true; });
  }
  tree.meta = meta;
  return meta;
}

const appMetaCache = new Map<string, { stamp: string; script?: string; buildable: boolean }>();

function appMetaStamp(root: string): string {
  const appsDir = path.join(root, "apps");
  const files = [
    path.join(root, "vibestack.json"),
    path.join(root, "package.json"),
    path.join(root, "pnpm-workspace.yaml"),
    path.join(root, "Cargo.toml"),
    path.join(root, "pyproject.toml"),
    path.join(root, "foundry.toml"),
    appsDir,
  ];
  if (fs.existsSync(appsDir)) {
    try {
      for (const name of fs.readdirSync(appsDir)) files.push(path.join(appsDir, name, "package.json"));
    } catch { /* ignore unreadable apps dir */ }
  }
  return stampPaths(files);
}

/** Cached `appScript` + `buildable` metadata for `root`, refreshed only when manifests change. @throws {never} */
export function cachedAppMeta(root: string): { script?: string; buildable: boolean } {
  const stamp = appMetaStamp(root);
  const hit = appMetaCache.get(root);
  if (hit && hit.stamp === stamp) return { script: hit.script, buildable: hit.buildable };
  let script: string | undefined;
  let canBuild: boolean;
  try { script = appScript(root); } catch { script = undefined; }
  try { canBuild = buildable(root); } catch { canBuild = false; }
  appMetaCache.set(root, { stamp, script, buildable: canBuild });
  return { script, buildable: canBuild };
}

/**
 * The specs as the page shows them, and everything `accept` would record (the `review` stage), or the
 * `problem` that keeps the specs from being read as one tree. A trusted call.
 */
export const readTree = trusted(function readTree(tree: ProjectTree): Pick<Snapshot, "specs" | "review" | "problem" | "graphs" | "specDir"> {
  const { root } = tree;
  const specDir = specDirOf(root);
  const texts = specTexts(root);
  const entries = Object.entries(texts).sort(([a], [b]) => specOrder(a, b, specDir));
  const { componentsStamp, citationsStamp, components, citations: allCitations, journeys } = ensureTreeMeta(tree);
  const graphKey = short(`${specDir}\0${entries.map(([f, t]) => `${f}\0${t}`).join("\0")}\0${componentsStamp}\0${citationsStamp}`);
  let specs: SpecView[];
  let graphs: Record<string, SpecModelGraph>;
  if (tree.graphCache && tree.graphCache.key === graphKey) {
    specs = tree.graphCache.specs;
    graphs = tree.graphCache.graphs;
  } else {
    specs = entries
      .map(([file, text]) => ({ file, module: specName(file, specDir), hash: short(text), text, outline: outlineOf(file, text) }));
    graphs = Object.fromEntries(
      specs.map((s) => [s.file, graphOfSpec(s.file, specDir, s.text, components, journeys)]),
    );
    tree.graphCache = { key: graphKey, specs, graphs };
  }
  try {
    const previous = tree.parsed;
    let read: ReviewSpec[];
    if (previous && entries.length === previous.fileCount && entries.every(([file, text]) => previous.texts[file] === text)) {
      read = previous.specs;
    } else {
      delete tree.parsed;
      const resolved = entries.length ? readSpecs(root, texts) : [];
      read = resolved.filter((spec) => !isStd(spec.file))
        .map(({ file, name, preamble, rules, stories, uses }) => ({ file, name, preamble, rules, stories, uses }));
      if (read.length === resolved.length) tree.parsed = { texts, fileCount: entries.length, specs: read };
    }
    const locks = new Map<string, Lock>();
    const citedAt = citationLookup(root, allCitations);
    return { specDir, specs, graphs, review: [...read.flatMap((s) => pending(root, s, read, locks, citedAt).map((p) => reviewItem(p, s.file))), ...[...pendingSpecs(root, read), ...safePendingContracts(root)].map((p) => reviewItem(p))] };
  } catch (e) { return { specDir, specs, graphs, review: [], problem: (e as Error).message }; }
}, [Error]);

/** Build a live SpecModelGraph for an unsaved spec draft with project component and test backlinks. A trusted call. */
export const graphOfDraft = trusted(function graphOfDraft(tree: ProjectTree, file: string, text: string): SpecModelGraph {
  const { components, journeys } = ensureTreeMeta(tree);
  return graphOfSpec(file, specDirOf(tree.root), text, components, journeys);
}, [Error]);

/** Start or reuse the embedded Vite preview server for `root`, or return `{ url: null, mode: "none" }`. */
export async function studioPreview(root: string, allowedOrigins: readonly string[] = []): Promise<PreviewInfo> {
  let components: ComponentIndex | undefined;
  try { components = componentsOf(root); } catch { components = undefined; }
  return ensurePreview(root, components, allowedOrigins);
}

export { closePreview, specDirOf };

let pageBuild: Promise<unknown> | undefined;

function resolveWorkspaceInput(specifier: string): string | undefined {
  try {
    return fileURLToPath(import.meta.resolve(specifier));
  } catch {
    return undefined;
  }
}

function pageIsFresh(studio: string): boolean {
  const built = fs.statSync(path.join(PUBLIC, "index.html"), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (built <= 0) return false;
  const newest = (dir: string): number => fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => e.name === "node_modules" ? n
    : Math.max(n, e.isDirectory() ? newest(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).mtimeMs), 0);
  const uiEntry = resolveWorkspaceInput("@repo/ui");
  const tokensEntry = resolveWorkspaceInput("@repo/design-system/tokens.json");
  const inputs = [
    path.join(studio, "src", "page"),
    path.join(studio, "src", "markdown.ts"),
    path.join(studio, "src", "doc.ts"),
    path.join(studio, "src", "graph.ts"),
    path.join(studio, "src", "prototype-types.ts"),
    path.join(studio, "package.json"),
    path.join(studio, "gen", "index.ts"),
    path.join(studio, "gen", "outline.ts"),
    path.join(studio, "gen", "components.ts"),
    path.join(studio, "gen", "components.effect.vibe"),
    path.join(studio, "gen", "components.react.ts"),
    path.join(studio, "vite.config.ts"),
    path.join(studio, "pack-page.ts"),
    path.join(TOOLS, "scan.ts"),
    path.join(TOOLS, "design"),
    ...(uiEntry ? [path.dirname(uiEntry), path.resolve(path.dirname(uiEntry), "..", "styles.css")] : []),
    ...(tokensEntry ? [tokensEntry] : []),
  ].filter((f) => fs.existsSync(f));
  return inputs.every((f) => (fs.statSync(f).isDirectory() ? newest(f) : fs.statSync(f).mtimeMs) <= built);
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function withPageBuildLock<T>(studio: string, fn: () => Promise<T>): Promise<T> {
  const lockDir = path.join(studio, ".vibe");
  const lockFile = path.join(lockDir, "page-build.lock");
  fs.mkdirSync(lockDir, { recursive: true });
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      try { fs.writeFileSync(fd, `${process.pid}\n`); } finally { fs.closeSync(fd); }
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let stale = false;
      try {
        const text = fs.readFileSync(lockFile, "utf8").trim();
        const pid = Number(text);
        const stat = fs.statSync(lockFile);
        if ((text && !pidAlive(pid)) || Date.now() - stat.mtimeMs > 120_000) stale = true;
      } catch {
        stale = false;
      }
      if (stale) {
        try { fs.unlinkSync(lockFile); } catch { /* raced */ }
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for Studio page build lock: ${lockFile}`, { cause: e });
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.unlinkSync(lockFile); } catch { /* already removed */ }
  }
}

/**
 * The page, built: from a source checkout, Vite builds it again when anything it is built from is newer than the
 * build; a packaged studio ships it built and skips rebuilding.
 */
export async function buildPage(): Promise<void> {
  if (BUNDLED) return;
  while (pageBuild) await pageBuild;
  const studio = STUDIO_ROOT;
  if (pageIsFresh(studio)) return;
  pageBuild = withPageBuildLock(studio, async () => {
    if (pageIsFresh(studio)) return;
    const viteSpecifier = "vite";
    const { build } = (await import(viteSpecifier)) as { build(config: { configFile: string }): Promise<unknown> };
    await build({ configFile: path.join(studio, "vite.config.ts") });
  });
  try {
    await pageBuild;
  } finally {
    pageBuild = undefined;
  }
}

/**
 * The component catalogs the story generator wrote in the project and in its workspace packages, as one,
 * each source path from the project root; undefined when there are none. A trusted call.
 */
export const componentsOf = trusted(function componentsOf(root: string): ComponentIndex | undefined {
  if (!hasReactOwner(root)) return undefined;
  const dirs = catalogDirs(root);
  const found = dirs.flatMap((dir) => {
    const index = readJson<ComponentIndex>(path.join(root, dir, "generated/stories/catalog.json"));
    return index ? [{ dir, index }] : [];
  });
  if (!found.length) return undefined;
  return {
    version: 1,
    // A component catalogued both in the project and in its package is shown once.
    components: [...new Map(found.flatMap(({ dir, index }) => index.components.map((c) => {
      const file = path.posix.join(dir, c.source.file);
      // Its model and design documents are its package's own, or else the root's (`owner`).
      const here = (doc: string) => (fs.existsSync(path.join(root, dir, doc.replace(/#.*$/, ""))) ? path.posix.join(dir, doc) : doc);
      return [`${file}#${c.name}`, {
        ...c, source: { ...c.source, file },
        ...(c.model && { model: { ...c.model, spec: here(c.model.spec) } }),
        ...(c.design && { design: c.design.map(here) }),
        ...(c.citations && { citations: c.citations.map((cit) => ({ ...cit, spec: here(cit.spec) })) }),
      }] as const;
    }))).values()],
  };
}, [Error]);

/** A job as the page sees it: what ran, how it ended, and the last of what it printed. */
export interface JobView { label: string; status: "running" | "passed" | "failed" | "stopped"; started: number; finished?: number; log: string[] }
/** The last check's results as they arrive; once it finished, its whole report and when. */
export interface Check { results: Result[]; ok?: boolean; next?: string; finished?: number }
/** Everything the page (./page/) shows for a project, as ./server.vibe answers `GET /api/project`. */
export interface Snapshot {
  project: { id: string; name: string; root: string };
  specDir: string;
  session: Session;
  heard: boolean;
  specs: SpecView[];
  graphs: Record<string, SpecModelGraph>;
  review: ReviewItem[];
  /** Whether a person signs the review off (`signsOff`); otherwise a check records it. */
  signOff: boolean;
  problem?: string;
  manifest?: Manifest;
  prompt: string;
  check?: Check;
  jobs: Partial<Record<"check" | "agent" | "accept" | "build", JobView>>;
  agents: { id: string; label: string; available: boolean; link?: string }[];
  /**
   * The project's app: the script that runs it, where it serves once it says so, the last of what it printed, and
   * whether it has a `build` script to build it with.
   */
  app: { script?: string; url?: string; log: string[]; buildable: boolean };
}

/** What the page asks to publish: each file as it was loaded (`base`, a hash) and as it is now (`text`, null to delete). */
export interface Publish { files: { file: string; base: string | null; text: string | null }[]; origins: [string, string | null][]; force?: boolean }
interface State { baseline: Record<string, string>; ids: Ids }
/** What publishing writes, or why it may not. */
export type Plan =
  | { status: 400 | 409; body: { error: string; conflicts?: string[] } }
  | { status: 200; disk: Record<string, string>; state: State; manifest: Manifest };

/**
 * Check a publish against the project, and work out the manifest it leaves: the baseline the agent last synced, and
 * where each story and rule came from. A trusted call. */
export const planPublish = trusted(function planPublish(root: string, body: Publish): Plan {
  if (!body || !Array.isArray(body.files) || !Array.isArray(body.origins)) {
    return { status: 400, body: { error: "files and origins arrays are required" } };
  }
  const malformedFile = body.files.find((f) => !f || typeof f !== "object" || typeof f.file !== "string" || (f.text !== null && typeof f.text !== "string") || (f.base !== null && typeof f.base !== "string"));
  if (malformedFile !== undefined) {
    return { status: 400, body: { error: "each file entry must have file, base, and text" } };
  }
  const malformedOrigin = body.origins.find((o) => !Array.isArray(o) || o.length !== 2 || typeof o[0] !== "string" || (o[1] !== null && typeof o[1] !== "string"));
  if (malformedOrigin !== undefined) {
    return { status: 400, body: { error: "origins must be [id, origin] pairs" } };
  }
  const dir = specDirOf(root);
  const inTree = new RegExp(`^${escapeRegex(dir)}/.+\\.md$`);
  const outside = body.files.find((f) => typeof f.file !== "string" || !inTree.test(f.file));
  if (outside) return { status: 400, body: { error: `${String(outside.file)}: a spec lives under ${dir}/ and ends in .md` } };
  const disk = specTexts(root);
  const conflicts = body.force ? [] : body.files.filter((f) => (f.file in disk ? short(disk[f.file]) : null) !== f.base).map((f) => f.file);
  if (conflicts.length) return { status: 409, body: { error: "changed on disk since you loaded it", conflicts } };
  const next = { ...disk };
  for (const f of body.files) {
    try {
      specName(f.file, dir);
      let target = root;
      for (const segment of f.file.split("/")) {
        target = path.join(target, segment);
        if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${f.file}: spec paths may not be symlinks`);
      }
      if (f.text !== null) parseSpec(root, f.file, f.text, dir);
    } catch (e) { return { status: 400, body: { error: (e as Error).message } }; }
    if (f.text === null) delete next[f.file];
    else next[f.file] = f.text;
  }
  const origins = new Map(body.origins);
  for (const f of body.files) if (f.text !== null) {
    const stray = nodesOf(f.file, f.text).find((n) => !origins.has(n.id));
    if (stray) return { status: 400, body: { error: `${f.file}: "${stray.heading}" would be a heading; a line of prose may not start with ## or ###` } };
  }
  const state = readJson<State>(stateFile(root)) ?? { baseline: disk, ids: {} };
  const inBaseline = new Set(Object.entries(state.baseline).flatMap(([f, t]) => nodesOf(f, t).map((n) => n.id)));
  const baseOf = (id: string) => (id in state.ids ? state.ids[id] : inBaseline.has(id) ? id : null);
  const ids: Ids = {};
  for (const [file, text] of Object.entries(next)) for (const n of nodesOf(file, text)) {
    const origin = body.files.some((f) => f.file === file) ? origins.get(n.id) ?? null : n.id;
    ids[n.id] = origin === null ? null : baseOf(origin);
  }
  return { status: 200, disk, state: { baseline: state.baseline, ids }, manifest: manifestOf(root, state.baseline, next, ids) };
}, [Error]);
