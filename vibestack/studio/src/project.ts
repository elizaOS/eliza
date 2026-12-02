// What Studio reads of a project, through the tools' own synchronous API, and the
// Node edges Effect has no service for. Everything that runs, writes or serves is ./server.vibe's.
// README, "Studio".
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { trusted } from "vibelang-runtime";
import { loadConfig } from "../../config.ts";
import type { Result } from "../../pipeline.ts";
import { isStd, parseSpec, readSpecs, specFiles, specName } from "../../parse.ts";
import { citationLookup, ledgerFile, pending, pendingContracts, pendingKey, pendingSpecs, type Lock, type Pending, type ReviewSpec } from "../../review.ts";
import { appScript as scriptOfApp, citations, codeDirs, filesUnder, packageCode, packageScripts, projectRoot, servedAt, short, writeWhole, type Citation } from "../../util.ts";
import type { Session, Verdict } from "../gen/index.ts";
import type { Outline } from "../gen/outline.ts";
import { manifestOf, nodesOf, type Ids, type Manifest } from "./doc.ts";
import { graphOfSpec, simulateModule, type SpecModelGraph } from "./graph.ts";
import { outlineOf, specOrder } from "./markdown.ts";
import { closePreview, ensurePreview, type PreviewInfo } from "./preview.ts";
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
const VIBESTACK_RELEASE_TARBALL = "https://github.com/lalalune/vibestack/releases/latest/download/vibestack.tgz";

/**
 * Resolve the target project's `spec` command in priority order:
 * 1. Target project's `node_modules/.bin/spec`
 * 2. Target project's vendored `vibestack/spec.ts`
 * 3. Monorepo sibling `packages/vibestack/{dist/spec.js,src/spec.ts}`
 * 4. Fallback `pnpm dlx --package=<GitHub Release tarball> vibestack`
 * @throws {never}
 */
export function specCommand(root: string, args: string[]): [string, string[]] {
  const localBin = path.join(root, "node_modules", ".bin", SPEC_BIN);
  if (fs.existsSync(localBin)) return [localBin, args];

  const vendored = path.join(root, "vibestack", "spec.ts");
  if (fs.existsSync(vendored)) return [NODE, [vendored, ...args]];

  const siblingCandidates = BUNDLED
    ? [
        path.join(root, "packages", "vibestack", "dist", "spec.js"),
        path.join(root, "packages", "vibestack", "src", "spec.ts"),
        path.resolve(STUDIO_ROOT, "..", "..", "dist", "spec.js"),
        path.resolve(STUDIO_ROOT, "..", "spec.ts"),
      ]
    : [
        path.join(root, "packages", "vibestack", "src", "spec.ts"),
        path.join(root, "packages", "vibestack", "dist", "spec.js"),
        path.resolve(STUDIO_ROOT, "..", "spec.ts"),
        path.resolve(STUDIO_ROOT, "..", "..", "dist", "spec.js"),
      ];
  const sibling = siblingCandidates.find((file) => fs.existsSync(file));
  if (sibling) return [NODE, [sibling, ...args]];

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
/** The program that says whether another is on the PATH. @throws {never} */
export const finder = () => (process.platform === "win32" ? "where" : "which");

const readJson = <T>(file: string): T | undefined => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined);
/** The project's name in its package.json, or its directory's. A trusted call: VibeLang code receives its `Error`s as failures. */
export const projectName = trusted((root: string) => readJson<{ name?: string }>(path.join(root, "package.json"))?.name ?? path.basename(root), [Error]);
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
 * The script that runs the project's app (spec/index.md, "The app can be started and stopped whenever, beside any job"):
 * `start`, or `dev` when that is not the studio; undefined when there is none. A trusted call.
 */
export const appScript = trusted(scriptOfApp, [Error]);

/** Whether the project can be built: it has a `build` script (spec/index.md, "The app is built from published specs, when no job runs"). A trusted call. */
export const buildable = trusted((root: string) => buildCommand(root) !== undefined, [Error]);

/**
 * How the project is built (spec/index.md, "The app is built from published specs, when no job runs"): at a workspace
 * root, every app under `apps/` that has a `build` script; elsewhere, the project's own `build` script. A trusted call.
 */
export const buildCommand = trusted(function buildCommand(root: string): [string, string[]] | undefined {
  const apps = path.join(root, "apps");
  const workspaceApps = fs.existsSync(path.join(root, "pnpm-workspace.yaml")) && fs.existsSync(apps)
    && fs.readdirSync(apps).some((name) => packageScripts(path.join(apps, name)).build);
  return workspaceApps ? ["pnpm", ["--filter", "./apps/*", "run", "build"]] : packageScripts(root).build ? ["pnpm", ["run", "build"]] : undefined;
}, [Error]);

export { servedAt };

/** `spec studio [<directory>]`'s project: the directory, which must hold a spec tree. A trusted call. */
export const studioRoot = trusted(function studioRoot(cwd: string, directory: string): string {
  const root = projectRoot(directory, cwd);
  if (!fs.statSync(path.join(root, "spec"), { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${root}: no spec/ directory; run \`spec init\` in the project first`);
  return root;
}, [Error]);

/** Every Markdown spec in the tree, by its path from the project root. A trusted call. */
export const specTexts = trusted(function specTexts(root: string): Record<string, string> {
  return Object.fromEntries(specFiles(root).map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]));
}, [Error]);

/** What the files under spec/ are on disk, to tell when they change; without sign-off (`signsOff`) the review ledger is the check's own record, and left out. @throws {never} */
export function specStamp(root: string): string | undefined {
  try {
    const recorded = signsOff(root) ? undefined : path.relative(root, ledgerFile(root)).split(path.sep).join("/");
    return short(filesUnder(root, "spec").filter((file) => file !== recorded).map((file) => {
      const stat = fs.lstatSync(path.join(root, file), { bigint: true, throwIfNoEntry: false });
      return `${file} ${stat?.ino} ${stat?.ctimeNs} ${stat?.size}`;
    }).join("\n"));
  } catch {
    return undefined;
  }
}

/** The command a person or agent runs in a project to check it: its own script if it can, else the delegated spec command. A trusted call. */
export const checkCommand = trusted(function checkCommand(root: string): string {
  const scripts = packageScripts(root);
  const hasSpecBin = fs.existsSync(path.join(root, "node_modules", ".bin", SPEC_BIN)) || !scripts.check?.startsWith("spec ");
  if (scripts.check && hasSpecBin) return "pnpm check";
  const [program, args] = specCommand(root, ["check"]);
  const shown = program === NODE ? "node" : program;
  return [shown, ...args.map((arg) => (path.isAbsolute(arg) ? path.relative(root, arg) : arg))].join(" ");
}, [Error]);

/** The sync skill, as a path from the project root: its own copy, or the nearest one above it. @throws {never} */
export function skillPath(root: string): string {
  for (let dir = root; ; dir = path.dirname(dir)) {
    const file = path.join(dir, ".agents/skills/sync/SKILL.md");
    if (fs.existsSync(file)) return path.relative(root, file);
    if (dir === path.dirname(dir)) return ".agents/skills/sync/SKILL.md";
  }
}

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

const signOffCache = new Map<string, { stamp: string; value: boolean }>();

function configStamp(root: string): string {
  return [path.join(root, "vibestack.json"), path.join(root, "package.json")].map((file) => {
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    return `${stat?.ino ?? ""}:${stat?.mtimeNs ?? ""}:${stat?.size ?? ""}`;
  }).join("|");
}

/**
 * Whether the project signs off each review with `accept`, its `signOff` setting. A configuration that cannot be read is
 * the check's to report, and keeps the sign-off. @throws {never}
 */
export function signsOff(root: string): boolean {
  const stamp = configStamp(root);
  const cached = signOffCache.get(root);
  if (cached && cached.stamp === stamp) return cached.value;
  let value: boolean;
  try {
    value = loadConfig(root).signOff;
  } catch {
    value = true;
  }
  signOffCache.set(root, { stamp, value });
  return value;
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
  meta?: { componentsStamp: string; citationsStamp: string; components?: ComponentIndex; citations: Citation[] };
  graphCache?: { key: string; specs: SpecView[]; graphs: Record<string, SpecModelGraph> };
}

function stampPaths(paths: string[]): string {
  return short(paths.map((full) => {
    const stat = fs.lstatSync(full, { bigint: true, throwIfNoEntry: false });
    return `${full} ${stat?.ino} ${stat?.ctimeNs} ${stat?.size}`;
  }).join("\n"));
}

function catalogPaths(root: string): string[] {
  const dirs = [".", ...["apps", "packages"].flatMap((d) => (fs.existsSync(path.join(root, d)) ? fs.readdirSync(path.join(root, d)).map((n) => `${d}/${n}`) : []))];
  return dirs.map((dir) => path.join(root, dir, "generated/stories/catalog.json"));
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

function ensureTreeMeta(tree: ProjectTree): NonNullable<ProjectTree["meta"]> {
  const { root } = tree;
  const componentsStamp = stampPaths(catalogPaths(root));
  const citationsStamp = stampPaths(citationSourcePaths(root));
  if (tree.meta && tree.meta.componentsStamp === componentsStamp && tree.meta.citationsStamp === citationsStamp) {
    return tree.meta;
  }
  const components = (() => { try { return componentsOf(root); } catch { return undefined; } })();
  const allCitations = (() => { try { return citations(root); } catch { return []; } })();
  tree.meta = { componentsStamp, citationsStamp, components, citations: allCitations };
  return tree.meta;
}

/**
 * The specs as the page shows them, and everything `accept` would record (the `review` stage), or the
 * `problem` that keeps the specs from being read as one tree. A trusted call.
 */
export const readTree = trusted(function readTree(tree: ProjectTree): Pick<Snapshot, "specs" | "review" | "problem" | "graphs"> {
  const { root } = tree;
  const texts = specTexts(root);
  const entries = Object.entries(texts).sort(([a], [b]) => specOrder(a, b));
  const { componentsStamp, citationsStamp, components, citations: allCitations } = ensureTreeMeta(tree);
  const graphKey = short(`${entries.map(([f, t]) => `${f}\0${t}`).join("\0")}\0${componentsStamp}\0${citationsStamp}`);
  let specs: SpecView[];
  let graphs: Record<string, SpecModelGraph>;
  if (tree.graphCache && tree.graphCache.key === graphKey) {
    specs = tree.graphCache.specs;
    graphs = tree.graphCache.graphs;
  } else {
    specs = entries
      .map(([file, text]) => ({ file, module: specName(file), hash: short(text), text, outline: outlineOf(file, text) }));
    graphs = Object.fromEntries(
      specs.map((s) => [s.file, graphOfSpec(s.file, s.text, components, allCitations)]),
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
    return { specs, graphs, review: [...read.flatMap((s) => pending(root, s, read, locks, citedAt).map((p) => reviewItem(p, s.file))), ...[...pendingSpecs(root, read), ...safePendingContracts(root)].map((p) => reviewItem(p))] };
  } catch (e) { return { specs, graphs, review: [], problem: (e as Error).message }; }
}, [Error]);

/** Build a live SpecModelGraph for an unsaved spec draft with project component and test backlinks. A trusted call. */
export const graphOfDraft = trusted(function graphOfDraft(treeOrRoot: ProjectTree | string, file: string, text: string): SpecModelGraph {
  if (typeof treeOrRoot !== "string") {
    const meta = ensureTreeMeta(treeOrRoot);
    return graphOfSpec(file, text, meta.components, meta.citations);
  }
  const components = (() => { try { return componentsOf(treeOrRoot); } catch { return undefined; } })();
  const allCitations = (() => { try { return citations(treeOrRoot); } catch { return []; } })();
  return graphOfSpec(file, text, components, allCitations);
}, [Error]);

/** Start or reuse the embedded Vite preview server for `root`, or return `{ url: null, mode: "none" }`. */
export async function studioPreview(root: string, allowedOrigins: readonly string[] = []): Promise<PreviewInfo> {
  let components: ComponentIndex | undefined;
  try { components = componentsOf(root); } catch { components = undefined; }
  return ensurePreview(root, components, allowedOrigins);
}

export { closePreview, simulateModule };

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
  const dirs = [".", ...["apps", "packages"].flatMap((d) => (fs.existsSync(path.join(root, d)) ? fs.readdirSync(path.join(root, d)).map((n) => `${d}/${n}`) : []))];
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
  // Nothing but a spec is written or deleted, whatever the page sends.
  const outside = body.files.find((f) => typeof f.file !== "string" || !/^spec\/.+\.md$/.test(f.file));
  if (outside) return { status: 400, body: { error: `${String(outside.file)}: a spec lives under spec/ and ends in .md` } };
  const disk = specTexts(root);
  const conflicts = body.force ? [] : body.files.filter((f) => (f.file in disk ? short(disk[f.file]) : null) !== f.base).map((f) => f.file);
  if (conflicts.length) return { status: 409, body: { error: "changed on disk since you loaded it", conflicts } };
  const next = { ...disk };
  for (const f of body.files) {
    try {
      specName(f.file);
      let target = root;
      for (const segment of f.file.split("/")) {
        target = path.join(target, segment);
        if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${f.file}: spec paths may not be symlinks`);
      }
      if (f.text !== null) parseSpec(root, f.file, f.text);
    } catch (e) { return { status: 400, body: { error: (e as Error).message } }; }
    if (f.text === null) delete next[f.file];
    else next[f.file] = f.text;
  }
  // Every heading the page meant to write is a heading of the text: a prose line that starts with ## would not be.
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
