// The explore stage (SPEC.md, "Exploring the page"): Bombadil drives the package's page in Chromium, as its app script
// serves it, and checks the properties of test/bombadil.ts, or Bombadil's defaults, on every state it reaches.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { hashAssetDirectory } from "./alchemy.ts";
import { installedPackages, otherToolBuild, toolScripts, toolsCode, withExploreTools } from "./cache.ts";
import { chromiumForExplore } from "./chromium.ts";
import { loadConfig, ownerConfigFor, type ResolvedOwnerConfig } from "./config.ts";
import { currentCheckMemo } from "./installed.ts";
import { exec, findBin, onPath, startGroup, writeWhole } from "./run.ts";
import { vibestackCommand } from "./skill-links.ts";
import { pageEnvironment, targetEnvironment } from "./targets/stamps.ts";
import { getTarget, loadTarget } from "./targets/index.ts";
import { collectOwnerFiles, resolveDirectCargoCommand } from "./targets/shared.ts";
import { profile, type TestProfile } from "./testing/profile.ts";
import { appScript, COLOUR, COUNTEREXAMPLES, dependencyFiles, DRIVERS, fileDigest, filesUnder, indent, isTestFile, lockSliceDigest, manifest, NAMES_PATHS, packageFiles, packageManager, quoteCommandBin, readFileWithDigest, servedAt, TRACES, tsApi, workspacePackages, type Remember, type Reported } from "./util.ts";

const SPECIFICATION = "test/bombadil.ts";
const ALT_SPECIFICATION = "tests/bombadil.ts";
const SAVED = "test/__traces__/bombadil";
/** The platforms the Bombadil package has an executable for. */
const PLATFORMS = ["linux-x64", "linux-arm64", "darwin-arm64"];
/** How long an app script may take to print the address it serves at: some build before they serve. */
const SAYS_WHERE_WITHIN = 300_000;
/** How long the address an app script printed may take to answer before its page is explored. */
const ANSWERS_WITHIN = 60_000;

const NON_TS_PAGE_CANDIDATES = ["static/index.html", "templates/index.html", "web/index.html", "public/index.html"] as const;

export interface ExplorePlan {
  readonly owner: ResolvedOwnerConfig;
  readonly isTsLike: boolean;
  readonly page: string;
  readonly specFile?: string;
  readonly command?: string;
  readonly script?: "start" | "dev";
  readonly url?: string;
  readonly readyPath?: string;
}

export type Explored =
  | { kind: "held"; actions: number }
  | { kind: "broke"; properties: string[]; report: string }
  | { kind: "diverged"; output: string }
  | { kind: "failed"; why: string; output: string };

const pageOf = (root: string) => fs.existsSync(path.join(root, "index.html"))
  ? "index.html"
  : filesUnder(root, "src").find((f) => /(?:^|\/)index\.html$/.test(f) && fs.existsSync(path.join(root, f)));

/** A package's files that only its checks or tooling read: tests, docs, lint/test configs, stories, drivers, traces, counterexamples, contracts, proofs and spec/. */
const checkedOnly = (file: string) => isTestFile(file)
  || /^(?:vitest|eslint|knip|stylelint|playwright)\.(?:config|workspace)\.[^/]+$|^alchemy\.run\.ts$|^(?:README|AGENTS|CLAUDE|SPEC|CONTRIBUTING)\.md$|\.stories\.[^/.]+$|\.contract\.[^/.]+$|\.proof\.dfy$/.test(file)
  || [DRIVERS, TRACES, COUNTEREXAMPLES, "spec"].some((dir) => file.startsWith(`${dir}/`))
  || (file.startsWith("test/") && file !== SPECIFICATION);
/** A quoted path or package name, without its query or fragment. */
const QUOTED = /(["'`])([^"'`\s$?#]+)(?:[?#][^"'`\s]*)?\1/g;
/** The package a bare module specifier names. */
const BARE = /^((?:@[\w.-]+\/)?[\w.-]+)(?:\/|$)/;
/** How a module path may leave out its extension, or name a directory by its index. */
const SUFFIXES = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".vibe", ".vibex", ".css", ".json", "/index.ts", "/index.tsx", "/index.js"];

const isFile = (file: string) => { try { return fs.statSync(file).isFile(); } catch { return false; } };

/** The workspace package `name` as seen from `from`: its directory, or nothing for a package installed from a registry or not installed. */
function makeWorkspaceLookup(realPath: (target: string) => string) {
  const dirEntries = new Map<string, Set<string> | null>();
  const scopeEntries = new Map<string, Set<string> | null>();
  const indexedAncestors = new Set<string>();
  const knownTop = new Set<string>();
  const knownScoped = new Set<string>();
  const resolvedEntry = new Map<string, string | null>();
  const readDirSet = (dir: string, cache: Map<string, Set<string> | null>) => {
    let entries = cache.get(dir);
    if (entries !== undefined) return entries;
    try { entries = new Set(fs.readdirSync(dir)); } catch { entries = null; }
    cache.set(dir, entries);
    return entries;
  };
  const indexAncestors = (startDir: string) => {
    for (let dir = startDir; ; dir = path.dirname(dir)) {
      if (indexedAncestors.has(dir)) break;
      indexedAncestors.add(dir);
      const nm = path.join(dir, "node_modules");
      const top = readDirSet(nm, dirEntries);
      if (top) {
        for (const entry of top) {
          if (entry.startsWith("@")) {
            const scoped = readDirSet(path.join(nm, entry), scopeEntries);
            if (scoped) for (const sub of scoped) knownScoped.add(`${entry}/${sub}`);
          } else if (!entry.startsWith(".")) {
            knownTop.add(entry);
          }
        }
      }
      if (dir === path.dirname(dir)) break;
    }
  };
  const couldExist = (name: string) => (name.startsWith("@") ? knownScoped.has(name) : knownTop.has(name));
  const hasEntry = (dir: string, name: string): boolean => {
    const nm = path.join(dir, "node_modules");
    const top = readDirSet(nm, dirEntries);
    if (!top) return false;
    if (!name.startsWith("@")) return top.has(name);
    const slash = name.indexOf("/");
    if (slash < 0) return false;
    const scope = name.slice(0, slash);
    if (!top.has(scope)) return false;
    const scoped = readDirSet(path.join(nm, scope), scopeEntries);
    return scoped !== null && scoped.has(name.slice(slash + 1));
  };
  const lookup = (from: string, name: string): string | undefined => {
    const startDir = path.dirname(from);
    if (!indexedAncestors.has(startDir)) indexAncestors(startDir);
    if (!couldExist(name)) return undefined;
    for (let dir = startDir; ; dir = path.dirname(dir)) {
      if (hasEntry(dir, name)) {
        const at = path.join(dir, "node_modules", name);
        let target = resolvedEntry.get(at);
        if (target === undefined) {
          if (fs.existsSync(path.join(at, "package.json"))) {
            const real = realPath(at);
            target = real.split(path.sep).includes("node_modules") ? null : real;
          } else {
            target = null;
          }
          resolvedEntry.set(at, target);
        }
        if (target !== null) return target;
        if (fs.existsSync(path.join(at, "package.json"))) return undefined;
      }
      if (dir === path.dirname(dir)) return undefined;
    }
  };
  return { lookup, indexAncestors, couldExist };
}

/** The files a workspace package offers: what it exports, its entry points and its executables, or all it ships where it declares none. */
const RUNTIME_TOOL_RE = /(?:^|\/)(?:vite|device|run|memory|machine|conformance|design\/(?:generate|project|tokens))\.[cm]?[jt]s$/;

function offered(dir: string, subpath?: string): string[] {
  const pkg = manifest(dir);
  const leaves = (value: unknown): string[] => typeof value === "string" ? [value]
    : value && typeof value === "object" ? Object.entries(value).flatMap(([k, v]) => subpath && k === "types" ? [] : leaves(v))
    : [];
  const matchedExport = subpath && pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports) && subpath in pkg.exports
    ? (pkg.exports as Record<string, unknown>)[subpath]
    : undefined;
  const entries = matchedExport !== undefined
    ? leaves(matchedExport)
    : leaves([pkg.exports, pkg.main, pkg.module, pkg.browser, pkg.bin]);
  if (!entries.length) return dependencyFiles(dir, (file) => !file.startsWith("spec/")).map((file) => path.join(dir, file));
  return entries.flatMap((entry) => {
    const wildcard = entry.indexOf("*");
    if (wildcard === -1) return [path.resolve(dir, entry)];
    const under = path.resolve(dir, path.dirname(entry.slice(0, wildcard + 1)));
    if (!fs.statSync(under, { throwIfNoEntry: false })?.isDirectory()) return [];
    return packageFiles(under, () => true).map((file) => path.join(under, file));
  }).filter(isFile);
}

/** The literal public base in Vite's exported configuration names a URL. */
function isVitePublicBase(from: string, literal: RegExpMatchArray): boolean {
  if (!literal.input) return false;
  const ts = tsApi();
  const source = ts.createSourceFile(from, literal.input, ts.ScriptTarget.Latest, false);
  const exported = source.statements.find(ts.isExportAssignment)?.expression;
  let config = exported;
  if (exported && ts.isCallExpression(exported) && ts.isIdentifier(exported.expression)) {
    const callee = exported.expression.text;
    const isViteConfig = source.statements.some((stmt) => {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== "vite") return false;
      const imports = stmt.importClause?.namedBindings;
      return imports && ts.isNamedImports(imports) && imports.elements.some((item) => item.name.text === callee && (item.propertyName ?? item.name).text === "defineConfig");
    });
    if (isViteConfig) config = exported.arguments[0];
  }
  return !!config && ts.isObjectLiteralExpression(config) && config.properties.some((prop) => ts.isPropertyAssignment(prop)
    && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && prop.name.text === "base" && prop.initializer.getStart(source) === literal.index);
}

/**
 * What the page of the package at `root` reads, which its exploration is remembered under: the package's files but
 * those only its checks read; each file its code or its scripts name by a path, and each directory, which Tailwind
 * scans as text, where it lies in `project`, the project being checked, or in a package the page reads; what each
 * workspace package its code imports, or its scripts run, offers; and, in turn, what those name, the generated modules
 * it imports among them, or all of them where its code names none, as through an alias.
 * A page that runs one of these tools may run any of them, as Studio's does, and reads the code of them all, as the
 * stages do (cache.ts). An unbounded enclosing directory has no reusable fingerprint.
 */
function reachableScriptBodies(
  scripts: Readonly<Record<string, string>>,
  launch?: { readonly script?: "start" | "dev"; readonly command?: string },
): string[] {
  if (!launch || (!launch.script && !launch.command)) return Object.values(scripts).map(String);
  const seen = new Set<string>();
  const bodies: string[] = [];
  const queue: string[] = [];
  const enqueue = (name: string) => {
    if (seen.has(name) || !Object.hasOwn(scripts, name)) return;
    seen.add(name);
    const body = String(scripts[name]);
    bodies.push(body);
    queue.push(body);
    for (const hook of [`pre${name}`, `post${name}`]) {
      if (!seen.has(hook) && Object.hasOwn(scripts, hook)) enqueue(hook);
    }
  };
  if (launch.script) {
    enqueue(launch.script);
  } else if (launch.command) {
    bodies.push(launch.command);
    queue.push(launch.command);
  }
  const scriptNames = Object.keys(scripts);
  while (queue.length > 0) {
    const body = queue.pop()!;
    for (const name of scriptNames) {
      if (seen.has(name)) continue;
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(?:^|[\\s'"\`/(=,;])(?:run\\s+(?:-\\w+\\s+)*)?${escaped}(?:$|[\\s'"\`),;&|])`).test(body)) {
        enqueue(name);
      }
    }
  }
  return bodies;
}

function pageInputsInfo(
  root: string,
  mode: TestProfile = "normal",
  project?: string,
  launch?: { readonly script?: "start" | "dev"; readonly command?: string },
): { fingerprint: string; runsTools: boolean } | undefined {
  const memo = currentCheckMemo();
  const memoKey = memo
    ? `${path.resolve(root)}\0${mode}\0${project === undefined ? "" : path.resolve(project)}\0${launch?.script ?? ""}\0${launch?.command ?? ""}`
    : undefined;
  if (memoKey && memo!.pageInputs.has(memoKey)) return memo!.pageInputs.get(memoKey);
  const realCache = new Map<string, string>();
  const realPath = (target: string): string => {
    let resolved = realCache.get(target);
    if (resolved === undefined) {
      resolved = fs.realpathSync(target);
      realCache.set(target, resolved);
    }
    return resolved;
  };
  const base = realPath(root);
  const top = project === undefined ? undefined : realPath(project);
  const { lookup: workspacePackage, indexAncestors, couldExist } = makeWorkspaceLookup(realPath);
  indexAncestors(base);
  const fileKind = new Map<string, "file" | "dir" | "other">();
  const statKind = (target: string): "file" | "dir" | "other" => {
    let kind = fileKind.get(target);
    if (kind === undefined) {
      try {
        const s = fs.statSync(target, { throwIfNoEntry: false });
        kind = s?.isFile() ? "file" : s?.isDirectory() ? "dir" : "other";
      } catch {
        kind = "other";
      }
      fileKind.set(target, kind);
    }
    return kind;
  };
  const checkFile = (file: string) => statKind(file) === "file";
  const checkDirectory = (dir: string) => statKind(dir) === "dir";
  /** Each file the page reads, and whether it runs, so that what it names is read too, or is only scanned as text. */
  const reads = new Map<string, boolean>();
  const readDigests = new Map<string, string>();
  const queue: string[] = [];
  const read = (file: string, runs: boolean) => {
    if (reads.has(file) && (reads.get(file) || !runs)) return;
    reads.set(file, runs);
    if (runs) queue.push(file);
  };
  const packages = new Set([base]);
  const withinScope = (target: string) => top === undefined
    || [top, ...packages].some((dir) => {
      const rel = path.relative(dir, target);
      return rel.split(path.sep)[0] !== ".." && !path.isAbsolute(rel);
    });
  const found = new Map<string, string | undefined>();
  const offeredKeys = new Set<string>();
  const offer = (dir: string, subpath?: string) => {
    const narrow = subpath && manifest(dir).name === "vibestack" ? subpath : undefined;
    const key = narrow ? `${dir}\0${narrow}` : dir;
    if (offeredKeys.has(key) || offeredKeys.has(dir)) return;
    offeredKeys.add(key);
    if (!packages.has(dir)) {
      packages.add(dir);
      indexAncestors(dir);
      read(path.join(dir, "package.json"), false);
    }
    for (const file of offered(dir, narrow)) read(file, true);
  };
  let complete = true;
  const untrackedLinks = new Set<string>();
  const onSymlink = (file: string) => { untrackedLinks.add(path.join(base, file)); };
  const follow = (from: string, name: string, quoted?: RegExpMatchArray, allowBare = true) => {
    const before = quoted?.input?.slice(0, quoted.index);
    const cssSource = from.endsWith(".css") && before !== undefined && /(?:@source(?:\s+not)?\s*|\bsource\(\s*)$/.test(before);
    if (cssSource && quoted) {
      const pattern = quoted[0].slice(1, -1);
      const wildcard = pattern.search(/[*?{}[\]]/);
      if (wildcard >= 0) name = path.dirname(pattern.slice(0, wildcard) + "*");
    }
    const bareDirectory = (name === "." || name === "..") && before !== undefined &&
      /(?:\bfrom|\bimport|@import|\b(?:import|require(?:\.resolve)?|URL|opendir(?:Sync)?|readdir(?:Sync)?|glob(?:Sync)?)\s*\()\s*$/.test(before);
    if (cssSource || bareDirectory || name.startsWith("./") || name.startsWith("../")) {
      const at = path.resolve(path.dirname(from), name);
      if (checkDirectory(at)) {
        const dir = realPath(at);
        const toBase = path.relative(dir, base);
        if (toBase !== ".." && !toBase.startsWith(`..${path.sep}`) && !path.isAbsolute(toBase)) {
          // Vite's public base is a URL. A directory import, Tailwind source or dynamically
          // used directory URL may read the enclosing tree.
          const publicBase = dir === base && /^vite\.config\.[cm]?[jt]s$/.test(path.basename(from)) && quoted
            && /\bbase\s*:\s*$/.test(before ?? "") && isVitePublicBase(from, quoted);
          if (!publicBase) complete = false;
        } else if (withinScope(dir)) {
          untrackedLinks.delete(at);
          for (const f of packageFiles(dir, () => true, { onSymlink: () => { complete = false; } })) {
            const scanned = realPath(path.join(dir, f));
            if (!withinScope(scanned)) continue;
            const own = path.relative(base, scanned).split(path.sep).join("/");
            if (cssSource || own.startsWith("../") || !checkedOnly(own)) read(scanned, false);
          }
        }
      }
      let file: string | undefined;
      if (checkFile(at)) {
        file = at;
      } else {
        const tsSwap = /\.([cm]?)js(x?)$/.test(at) ? at.replace(/\.([cm]?)js(x?)$/, ".$1ts$2") : undefined;
        if (tsSwap && checkFile(tsSwap)) {
          file = tsSwap;
        } else {
          for (let i = 1; i < SUFFIXES.length; i++) {
            const candidate = at + SUFFIXES[i];
            if (checkFile(candidate)) { file = candidate; break; }
          }
        }
      }
      if (file) {
        const resolvedFile = realPath(file);
        if (withinScope(resolvedFile)) read(resolvedFile, true);
      }
      return;
    }
    if (!allowBare) return;
    const pkg = name.match(BARE)?.[1];
    if (!pkg) return;
    const fromDir = path.dirname(from);
    indexAncestors(fromDir);
    if (!couldExist(pkg)) return;
    const looked = `${fromDir}\0${pkg}`;
    if (!found.has(looked)) found.set(looked, workspacePackage(from, pkg));
    const dir = found.get(looked);
    if (dir) {
      const rest = name.slice(pkg.length);
      offer(dir, rest.startsWith("/") ? `.${rest}` : undefined);
    }
  };
  for (const file of packageFiles(base, (file) => !checkedOnly(file) && !file.startsWith("gen/"), { onSymlink })) read(path.join(base, file), true);
  const own = manifest(base);
  const words = new Set(reachableScriptBodies(own.scripts ?? {}, launch).flatMap((script) => script.split(/\s+/)));
  for (const word of words) if (word.startsWith("./") || word.startsWith("../")) follow(path.join(base, "package.json"), word);
  for (const name of Object.keys({ ...own.dependencies, ...own.devDependencies })) {
    const dir = workspacePackage(path.join(base, "package.json"), name);
    const { bin } = dir ? manifest(dir) : {};
    if (dir && (typeof bin === "string" ? [name.split("/").pop()!] : Object.keys(bin ?? {})).some((command) => words.has(command))) offer(dir);
  }
  const tools = new Set(toolScripts().map((tool) => realPath(tool)));
  // The other build of the same tools is not followed as page code either; the page reads all of it (cache.ts).
  const other = otherToolBuild();
  const built = other?.scripts ?? new Set<string>();
  const isRuntimeTool = (file: string) => RUNTIME_TOOL_RE.test(file.replaceAll("\\", "/"));
  const isTool = (file: string) => (tools.has(file) || built.has(file)) && !isRuntimeTool(file);
  let next = 0;
  const walk = () => {
    for (; complete && next < queue.length; next++) {
      const target = queue[next];
      if (!isTool(target) && NAMES_PATHS.test(target) && path.basename(target) !== "package.json") {
        const { sha: targetSha, text } = readFileWithDigest(target);
        readDigests.set(target, targetSha);
        const allowBare = !target.endsWith(".json") || path.basename(target).startsWith("tsconfig");
        for (const match of text.matchAll(QUOTED)) follow(target, match[2], match, allowBare);
      }
    }
  };
  walk();
  if (!complete) {
    if (memoKey) memo!.pageInputs.set(memoKey, undefined);
    return undefined;
  }
  const gen = path.join(base, "gen");
  if (checkDirectory(gen) && ![...reads.keys()].some((file) => path.dirname(file) === gen)) {
    for (const e of fs.readdirSync(gen, { withFileTypes: true })) if (e.isFile() && !e.name.endsWith(".qnt")) read(path.join(gen, e.name), true);
    walk();
  }
  if (!complete || untrackedLinks.size) {
    if (memoKey) memo!.pageInputs.set(memoKey, undefined);
    return undefined;
  }
  const runsBuilt = [...built].some((tool) => !isRuntimeTool(tool) && reads.has(tool));
  const builtBytes = runsBuilt ? other!.digest() : undefined;
  if (runsBuilt && builtBytes === undefined) {
    if (memoKey) memo!.pageInputs.set(memoKey, undefined);
    return undefined;
  }
  const runsTools = runsBuilt || [...tools].some((tool) => !isRuntimeTool(tool) && reads.has(tool));
  const hash = createHash("sha256").update(JSON.stringify(["page-v3", pageEnvironment(), process.versions.node, process.platform, process.arch, profile(mode), runsTools && toolsCode(), ...builtBytes ? [builtBytes] : []]));
  for (const [name, file] of [...reads.keys()].filter((file) => !isTool(file)).map((file) => [path.relative(base, file).split(path.sep).join("/"), file]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    hash.update(`${name}\0${readDigests.get(file) ?? fileDigest(file)}\0`);
  }
  const { lock } = packageManager(root);
  if (lock) hash.update(lockSliceDigest(lock, [...packages]));
  const result = { fingerprint: hash.digest("hex"), runsTools };
  if (memoKey) memo!.pageInputs.set(memoKey, result);
  return result;
}

export function pageInputs(root: string, mode: TestProfile = "normal", project?: string): string | undefined {
  return pageInputsInfo(root, mode, project)?.fingerprint;
}

/**
 * What a run of Bombadil found, from its exit status and what it printed: an exploration that took no action held
 * nothing, and a replay that could not follow its trace has diverged from the page.
 */
export function explored(status: number, stdout: string, stderr: string, replay: boolean): Explored {
  const lines = `${stdout}\n${stderr}`.replace(COLOUR, "").split("\n");
  const actions = lines.filter((l) => /^\d\d:\d\d\.\d{3} /.test(l));
  const tail = lines.filter((l) => l.trim()).slice(-40).join("\n");
  const overlay = actions.filter((l) => /content: "[^"]*node_modules\/[^"]*:\d+:\d+"\)$/.test(l)).length;
  if (!replay && overlay > 0 && overlay * 2 >= actions.length) {
    return { kind: "failed", why: "the page showed a build error, not the app: Bombadil clicked through the stack in Vite's error overlay. Run the app's dev script and open it to read the error; in a fresh checkout, build the workspace packages it imports first (`pnpm all build`)", output: tail };
  }
  if (status === 0 && (replay || actions.length)) return { kind: "held", actions: actions.length };
  if (status === 0) return { kind: "failed", why: "Bombadil took no action: Chrome took the whole time to start, or the page never settled between actions", output: tail };
  const properties = lines.flatMap((l) => l.match(/^(\S+) was violated:$/)?.slice(1) ?? []);
  if (status === 2 && properties.length) {
    const from = lines.findIndex((l) => /^\S+ was violated:$/.test(l));
    const to = lines.findIndex((l, i) => i > from && /^(?:Test|Reproduction) finished/.test(l));
    const violations = lines.slice(from, to < 0 ? undefined : to).join("\n").trim();
    const last = actions.slice(-15);
    const before = actions.length > last.length ? [`… ${actions.length - last.length} actions before these`] : [];
    return { kind: "broke", properties, report: [...before, ...last, ...last.length ? [""] : [], violations].join("\n") };
  }
  if (/failed to locate chromium/.test(tail)) return { kind: "failed", why: `Bombadil found no Chromium: run \`${vibestackCommand("doctor --install")}\`, or set CHROME to a Chrome or Chromium executable`, output: tail };
  if (replay && /reproduction and original test diverged!/.test(tail)) return { kind: "diverged", output: tail };
  return { kind: "failed", why: /stalled/i.test(tail) ? "the browser stalled while Bombadil explored the page" : `Bombadil could not ${replay ? "replay the trace" : "explore the page"} (exit ${status})`, output: tail };
}

export const MISSING_BOMBADIL_MESSAGE =
  "@antithesishq/bombadil is not installed (add it to devDependencies to enable browser exploration)";

export function findBombadilBin(ownerDir: string, projectDir = ownerDir): string | undefined {
  return findBin("bombadil", ownerDir)
    ?? (projectDir !== ownerDir ? findBin("bombadil", projectDir) : undefined)
    ?? onPath("bombadil");
}

export function resolveExplorePlan(
  directory: string,
  checking = directory,
  ownerOverride?: ResolvedOwnerConfig,
): ExplorePlan | undefined {
  const ownerDir = path.resolve(directory);
  const projectDir = path.resolve(checking);
  let owner: ResolvedOwnerConfig;
  if (ownerOverride) {
    owner = ownerOverride;
  } else {
    const rel = path.relative(projectDir, ownerDir).split(path.sep).join("/");
    const within = rel !== ".." && !rel.startsWith("../") && !path.isAbsolute(rel);
    owner = within ? ownerConfigFor(projectDir, rel === "." ? "" : rel) : ownerConfigFor(ownerDir, "");
  }
  const isTsLike = owner.lang === "vibelang" || owner.lang === "ts";
  const exploreCfg = owner.explore;
  let studioDev: string | undefined;
  try {
    studioDev = loadConfig(projectDir).studio.dev;
  } catch {
    studioDev = undefined;
  }
  const page = exploreCfg?.page
    ?? pageOf(ownerDir)
    ?? (!isTsLike ? NON_TS_PAGE_CANDIDATES.find((candidate) => isFile(path.join(ownerDir, candidate))) : undefined)
    ?? (exploreCfg?.command || exploreCfg?.url ? (exploreCfg.url ?? exploreCfg.readyPath ?? "/") : undefined);
  if (!page) return undefined;

  const specFile = exploreCfg?.spec
    ?? (isFile(path.join(ownerDir, SPECIFICATION)) ? SPECIFICATION : isFile(path.join(ownerDir, ALT_SPECIFICATION)) ? ALT_SPECIFICATION : undefined);

  let script: "start" | "dev" | undefined;
  let command: string | undefined;
  if (exploreCfg?.command) {
    command = exploreCfg.command;
  } else if (!isTsLike && owner.stages.explore === "auto" && !exploreCfg?.url && studioDev) {
    command = studioDev;
  } else if (isTsLike) {
    script = appScript(ownerDir);
    if (script) command = `${packageManager(ownerDir).name} run ${script}`;
  }

  return {
    owner,
    isTsLike,
    page,
    ...(specFile ? { specFile } : {}),
    ...(command ? { command } : {}),
    ...(script ? { script } : {}),
    ...(exploreCfg?.url ? { url: exploreCfg.url } : {}),
    ...(exploreCfg?.readyPath ? { readyPath: exploreCfg.readyPath } : {}),
  };
}

const EXPLORE_SKIP_DIRS = new Set([
  "node_modules", "dist", "build", "out", "coverage", "storybook-static",
  "__traces__", "__screenshots__", ".git", ".spec-cache", ".cache", ".studio",
  "target", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
  "cache", "broadcast", ".anchor", "test-ledger", ".build", ".gradle",
]);

const EXPLORE_MANIFEST_NAMES = new Set([
  "Cargo.toml", "Cargo.lock", "pyproject.toml", "uv.lock",
  "foundry.toml", "Anchor.toml", "package.json", "Package.swift",
  "build.gradle", "build.gradle.kts",
]);

export function isExploreExcludedPath(relPosix: string): boolean {
  const norm = relPosix.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  return /(?:^|\/)tests\/.*\.rs$/.test(norm)
    || /(?:^|\/)bin\/driver[^/]*\.rs$/.test(norm)
    || /(?:^|\/)(?:tests?\/)?(?:.*\/)?test_[^/]*\.py$/.test(norm)
    || /(?:^|\/)(?:tests?\/)?(?:.*\/)?[^/]+_test\.py$/.test(norm)
    || /(?:^|\/)tests?\/drivers(?:\/|$)/.test(norm)
    || /\.test\.[^/]+$/.test(norm)
    || /(?:^|\/)conftest\.py$/.test(norm);
}

export function nonTsExploreInputs(ownerDir: string, plan: ExplorePlan, mode: TestProfile): string | undefined {
  const backend = getTarget(plan.owner.lang);
  const compiled = backend?.exploreFingerprint?.(ownerDir, mode);
  if ((backend?.exploreFingerprint || plan.owner.lang === "rust") && !compiled) return undefined;
  const skipDirs = new Set<string>([...EXPLORE_SKIP_DIRS, ...(backend?.ignoreDirs ?? [])]);
  const manifests = new Set<string>([
    ...EXPLORE_MANIFEST_NAMES,
    ...(backend?.manifestFiles ?? []),
    ...(backend?.lockFiles ?? []),
  ]);
  const exts = new Set<string>([
    ".rs", ".py", ".pyi", ".sol", ".swift", ".kt", ".html", ".htm", ".css", ".js", ".mjs", ".ts",
    ...(backend?.extensions ?? []),
  ]);
  const hash = createHash("sha256").update(JSON.stringify([
    "explore-polyglot-v3",
    compiled,
    targetEnvironment(plan.owner.lang, false),
    plan.owner.lang,
    process.platform,
    process.arch,
    profile(mode),
    plan.command ?? "",
    plan.url ?? "",
    plan.readyPath ?? "",
    plan.page,
    plan.specFile ?? "",
  ]));
  const files = new Set<string>();
  let linked = false;
  const collected = collectOwnerFiles(
    ownerDir,
    skipDirs,
    (name) => manifests.has(name) || exts.has(path.extname(name)),
    [],
    () => { linked = true; },
  );
  if (linked) return undefined;
  for (const abs of collected) {
    const rel = path.relative(ownerDir, abs).split(path.sep).join("/");
    if (isExploreExcludedPath(rel)) continue;
    files.add(abs);
  }
  if (plan.specFile) {
    const absSpec = path.join(ownerDir, plan.specFile);
    if (isFile(absSpec)) files.add(absSpec);
  }
  if (plan.page && !/^https?:\/\//.test(plan.page) && !plan.page.startsWith("/")) {
    const absPage = path.join(ownerDir, plan.page);
    if (isFile(absPage)) {
      files.add(absPage);
      const pageDir = path.dirname(absPage);
      const relPageDir = path.relative(ownerDir, pageDir).split(path.sep).join("/");
      if (relPageDir && relPageDir !== "." && !relPageDir.startsWith("..")) {
        for (const rel of filesUnder(ownerDir, relPageDir)) {
          const abs = path.join(ownerDir, rel);
          if (isFile(abs)) files.add(abs);
        }
      }
    }
  }
  for (const sub of ["static", "templates", "public", "web"]) {
    const subDir = path.join(ownerDir, sub);
    if (fs.statSync(subDir, { throwIfNoEntry: false })?.isDirectory()) {
      for (const rel of filesUnder(ownerDir, sub)) {
        const abs = path.join(ownerDir, rel);
        if (isFile(abs)) files.add(abs);
      }
    }
  }
  if (!files.size) return undefined;
  for (const file of [...files].sort()) {
    hash.update(`${path.relative(ownerDir, file).split(path.sep).join("/")}\0${fileDigest(file)}\0`);
  }
  return hash.digest("hex");
}

/** One `bombadil browser test` of `origin`: a bounded exploration, or the replay of a saved trace. */
async function bombadil(root: string, bombadilExe: string, origin: string, how: { seconds: number } | { reproduce: string }, output: string, tmpDir: string, specFile?: string, signal?: AbortSignal): Promise<Explored> {
  if (signal?.aborted) return { kind: "failed", why: "aborted", output: "" };
  const specification = specFile && fs.existsSync(path.join(root, specFile)) ? [specFile] : [];
  const args = ["browser", "test", origin, ...specification, "--headless", "--no-sandbox", "--instrument-javascript=", "--output-path", output, "--output-path-overwrite",
    ...("seconds" in how ? ["--time-limit", `${how.seconds}s`, "--exit-on-violation"] : ["--reproduce", how.reproduce])];
  let browser: NodeJS.ProcessEnv;
  try { browser = await chromiumForExplore(); }
  catch (error) { return { kind: "failed", why: error instanceof Error ? error.message : String(error), output: "" }; }
  if (signal?.aborted) return { kind: "failed", why: "aborted", output: "" };
  fs.mkdirSync(tmpDir, { recursive: true });
  const r = await exec(bombadilExe, args, root, { ...process.env, NO_COLOR: "1", TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir, ...browser }, undefined, signal);
  return r.stopped ? { kind: "failed", why: r.stopped, output: `${r.stdout}${r.stderr}`.trim().split("\n").slice(-40).join("\n") } : explored(r.status, r.stdout, r.stderr, "reproduce" in how);
}

function newestMtimeIn(dir: string, limitMs: number): boolean {
  const dirStat = fs.statSync(dir, { throwIfNoEntry: false });
  if (dirStat && dirStat.mtimeMs > limitMs) return false;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return true; }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".cache" || entry.name === ".spec-cache" || entry.name === ".turbo") continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) return false;
    if (entry.isDirectory()) {
      if (!newestMtimeIn(full, limitMs)) return false;
    } else if (entry.isFile()) {
      const stat = fs.statSync(full, { throwIfNoEntry: false });
      if (stat && stat.mtimeMs > limitMs) return false;
    }
  }
  return true;
}

function viteConfigHasDevHooks(root: string): boolean {
  for (const name of ["vite.config.ts", "vite.config.js", "vite.config.mts", "vite.config.mjs"]) {
    const full = path.join(root, name);
    try {
      const text = fs.readFileSync(full, "utf8");
      if (/\b(?:proxy|configureServer)\b/.test(text)) return true;
    } catch { /* no config with this name */ }
  }
  return false;
}

const previewReceipt = (root: string) => path.join(root, ".cache", "vite-preview.json");

function previewKey(root: string, inputs: string): string {
  return JSON.stringify([inputs, hashAssetDirectory(path.join(root, "dist")).hash]);
}

export function recordPreviewBuild(root: string, before: string): void {
  if (isFile(path.join(root, "dist", "index.html")) && before === pageInputs(root)) {
    writeWhole(previewReceipt(root), previewKey(root, before));
  }
}

export function isFreshDist(root: string): boolean {
  if (process.env.VIBESTACK_EXPLORE_DEV === "1") return false;
  if (viteConfigHasDevHooks(root)) return false;
  const distIndex = path.join(root, "dist", "index.html");
  const distStat = fs.statSync(distIndex, { throwIfNoEntry: false });
  if (!distStat?.isFile() || !isFile(previewReceipt(root))) return false;
  const distMtime = distStat.mtimeMs;
  for (const name of ["index.html", "package.json", "tsconfig.json", "vite.config.ts", "vite.config.js", "vite.config.mts", "vite.config.mjs", ".env", ".env.local", ".env.development", ".env.production"]) {
    const stat = fs.statSync(path.join(root, name), { throwIfNoEntry: false });
    if (stat && stat.mtimeMs > distMtime) return false;
  }
  const { lock } = packageManager(root);
  if (lock) {
    const lockStat = fs.statSync(lock, { throwIfNoEntry: false });
    if (lockStat && lockStat.mtimeMs > distMtime) return false;
  }
  for (const subdir of ["src", "gen", "public"]) {
    const full = path.join(root, subdir);
    if (fs.existsSync(full) && !newestMtimeIn(full, distMtime)) return false;
  }
  for (const { directory, name } of workspacePackages(root)) {
    if (name === ".") continue;
    const pkgStat = fs.statSync(path.join(directory, "package.json"), { throwIfNoEntry: false });
    if (pkgStat && pkgStat.mtimeMs > distMtime) return false;
    for (const subdir of ["src", "dist", "gen", "generated"]) {
      const full = path.join(directory, subdir);
      if (fs.existsSync(full) && !newestMtimeIn(full, distMtime)) return false;
    }
  }
  try {
    const inputs = pageInputs(root);
    return inputs !== undefined && fs.readFileSync(previewReceipt(root), "utf8") === previewKey(root, inputs);
  } catch {
    return false;
  }
}

function nodeBinPath(root: string): string {
  const bins: string[] = [];
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", ".bin");
    if (fs.existsSync(candidate)) bins.push(candidate);
    const parent = path.dirname(dir);
    if (parent === dir) break;
  }
  const existing = process.env.PATH ?? "";
  return bins.length ? [...bins, ...(existing ? [existing] : [])].join(path.delimiter) : existing;
}

export function resolveViteServeCommand(root: string, script: string): string | undefined {
  const scripts = manifest(root).scripts;
  if (!scripts || scripts[`pre${script}`] !== undefined || scripts[`post${script}`] !== undefined) return undefined;
  const raw = scripts[script];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (/[;&|<>()$`\r\n"']/.test(trimmed)) return undefined;
  const match = /^(?:(?:pnpm\s+exec|npx)\s+)?vite(?:\s+(.*))?$/.exec(trimmed);
  if (!match) return undefined;
  const viteBin = findBin("vite", root);
  if (!viteBin) return undefined;
  const quotedBin = quoteCommandBin(viteBin);
  if (!quotedBin) return undefined;
  const rest = match[1]?.trim() ?? "";
  const isPlainDev = !rest || (/^--(?:host|port|strictPort|open|clearScreen)\b/.test(rest) && !/(?:^|\s)(?:--config|-c|--mode|-m)(?:=|\s|$)/.test(rest));
  if (isPlainDev && isFreshDist(root)) {
    return `${quotedBin} preview --host 127.0.0.1 --port 0 --strictPort=false`;
  }
  return rest ? `${quotedBin} ${rest}` : quotedBin;
}

/**
 * `origin` at the loopback address that first answers it over HTTP, or nothing if none does within `ANSWERS_WITHIN` or
 * before `ended`. `localhost` names both 127.0.0.1 and [::1], and Chrome tries [::1] first: a server listening on
 * 127.0.0.1 alone is reached through `localhost` only while no other process holds its port on [::1].
 */
async function answering(origin: string, ended: Promise<unknown>, cancelled?: AbortSignal, launch?: { url?: string; readyPath?: string }): Promise<string | undefined> {
  const at = (host: string) => Object.assign(new URL(origin), { hostname: host }).href;
  const addresses = new URL(origin).hostname === "localhost" ? ["127.0.0.1", "[::1]"].map(at) : [origin];
  const done = new AbortController();
  void ended.then(() => done.abort());
  const signal = AbortSignal.any([done.signal, AbortSignal.timeout(launch?.url ? SAYS_WHERE_WITHIN : ANSWERS_WITHIN), ...(cancelled ? [cancelled] : [])]);
  const answers = async (address: string) => {
    for (;;) {
      try {
        const probe = launch?.readyPath ? new URL(launch.readyPath, address) : address;
        const response = await fetch(probe, { redirect: "manual", signal });
        await response.body?.cancel();
        if (!(launch?.url || launch?.readyPath) || response.status < 500) return address;
        await new Promise((resolve) => setTimeout(resolve, 100));
      } catch (error) {
        if (signal.aborted) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  };
  try { return await Promise.any(addresses.map(answers)); }
  catch { return undefined; }
  finally { done.abort(); }
}

function resolveDirectPythonCommand(command: string, root: string): string | undefined {
  const trimmed = command.trim();
  if (/[;&|<>()$`\r\n"']/.test(trimmed)) return undefined;
  const match = /^((?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)uv\s+run(?:\s+--no-sync)?\s+(python3?|uvicorn)\s+(.*)$/.exec(trimmed);
  if (!match) return undefined;
  const [, envPrefix, tool, rest] = match;
  const binDir = path.join(root, ".venv", process.platform === "win32" ? "Scripts" : "bin");
  const candidates = process.platform === "win32"
    ? [`${tool}.exe`]
    : tool === "python" ? ["python", "python3"] : [tool];
  const exe = candidates.map((name) => path.join(binDir, name)).find((candidate) => fs.existsSync(candidate));
  if (!exe) return undefined;
  const quoted = quoteCommandBin(exe);
  return quoted ? `${envPrefix}${quoted} ${rest}` : undefined;
}

/** Run the package's app script or configured explore command until it serves, explore it, and stop it. */
export async function served<T>(root: string, launch: { command: string; script?: "start" | "dev"; url?: string; readyPath?: string }, checking: string, explore: (origin: string) => Promise<T>, onFailed: (failed: Extract<Explored, { kind: "failed" }>) => T, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return onFailed({ kind: "failed", why: "aborted", output: "" });
  const command = launch.command;
  const directVite = launch.script ? resolveViteServeCommand(root, launch.script) : undefined;
  const directPython = !directVite ? resolveDirectPythonCommand(launch.command, root) : undefined;
  const directCargo = !directVite && !directPython ? await resolveDirectCargoCommand(launch.command, root) : undefined;
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", BROWSER: "none", SPEC_TESTS: checking, ...(directVite ? { PATH: nodeBinPath(root) } : {}) };
  const app = startGroup(directVite ?? directPython ?? directCargo ?? launch.command, root, env);
  app.child.stdin.end();
  const said: string[] = [];
  let error: Error | undefined;
  const readers: readline.Interface[] = [];
  const onAbort = () => { void app.stop(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const origin = await new Promise<string | undefined>((resolve) => {
      if (signal?.aborted) { resolve(undefined); return; }
      const timer = setTimeout(() => resolve(undefined), SAYS_WHERE_WITHIN);
      const stopWait = () => { clearTimeout(timer); resolve(undefined); };
      signal?.addEventListener("abort", stopWait, { once: true });
      app.child.on("error", (e) => { error = e; });
      for (const stream of [app.child.stdout, app.child.stderr]) {
        const reader = readline.createInterface({ input: stream });
        readers.push(reader);
        reader.on("line", (line) => {
          if (line.trim() && said.push(line) > 40) said.shift();
          const at = servedAt(line);
          if (at) { clearTimeout(timer); signal?.removeEventListener("abort", stopWait); resolve(at); }
        });
      }
      if (launch.url) { clearTimeout(timer); signal?.removeEventListener("abort", stopWait); resolve(launch.url); }
      void app.closed.then(() => { clearTimeout(timer); signal?.removeEventListener("abort", stopWait); resolve(undefined); });
    });
    if (signal?.aborted) return onFailed({ kind: "failed", why: "aborted", output: "" });
    if (!origin) return onFailed({ kind: "failed", why: `\`${command}\` printed no http://localhost address ${error ? `(${error.message})` : app.child.exitCode === null ? `within ${SAYS_WHERE_WITHIN / 1000} s` : "before it ended"}: make it serve the page and print where`, output: said.join("\n") });
    const answered = await answering(origin, app.closed, signal, launch);
    if (signal?.aborted) return onFailed({ kind: "failed", why: "aborted", output: "" });
    if (!answered) {
      const readiness = launch.url || launch.readyPath
        ? `did not become ready at ${new URL(launch.readyPath ?? origin, origin).href}`
        : `printed ${origin}, and nothing answered there`;
      const until = app.child.exitCode === null
        ? `within ${(launch.url ? SAYS_WHERE_WITHIN : ANSWERS_WITHIN) / 1000} s`
        : "before it ended";
      const hint = launch.url
        ? "serve the page at the configured address and make its readiness endpoint respond"
        : "serve the page at the address the script prints, and print it once it listens";
      return onFailed({ kind: "failed", why: `\`${command}\` ${readiness} ${until}: ${hint}`, output: said.join("\n") });
    }
    return await explore(answered);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    for (const reader of readers) reader.close();
    await app.stop();
  }
}

/**
 * The explore stage of the package `directory`, checked from `checking`: nothing if it has no page. A trace saved by
 * an earlier failure is replayed first; then the page is explored for the profile's time. A pass is remembered until
 * what the page reads (`pageInputs`), the installed Bombadil and the packages it loads, or the script change.
 */
export async function explore(
  directory: string,
  remember: Remember,
  mode: TestProfile = "normal",
  checking = directory,
  options?: { findBombadil?: (root: string) => string | undefined; owner?: ResolvedOwnerConfig; signal?: AbortSignal },
): Promise<Reported<"explore" | "skipped">[]> {
  const signal = options?.signal;
  if (signal?.aborted) return [];
  const root = path.resolve(directory);
  const plan = resolveExplorePlan(root, checking, options?.owner);
  if (!plan) return [];
  const { page, specFile } = plan;
  const platform = `${process.platform}-${process.arch}`;
  if (!PLATFORMS.includes(platform)) return [[true, "skipped", `explore of ${page}: Bombadil runs on ${PLATFORMS.join(", ")}, not ${platform}; CI explores it`]];
  const bombadilExe = (options?.findBombadil ?? ((dir: string) => findBombadilBin(dir, path.resolve(checking))))(root);
  if (!bombadilExe) return [[true, "skipped", `explore of ${page}: ${MISSING_BOMBADIL_MESSAGE}`]];
  if (!plan.command && !plan.url) {
    const why = plan.isTsLike
      ? `${page} is a page, and package.json has no start or dev script that serves it: add one that prints the address it serves at`
      : `${page} is a page, and no explore.command, explore.url, or studio.dev is configured to serve it`;
    return [[false, "explore", why, "", page]];
  }
  const saved = path.join(root, SAVED);
  const commandLabel = plan.command ?? plan.url!;
  const specification = specFile && fs.existsSync(path.join(root, specFile)) ? specFile : "Bombadil's defaults";
  const broke = (r: Extract<Explored, { kind: "broke" }>, how: string): Reported<"explore"> => [false, "explore", `${page}: the page ${how} ${r.properties.join(", ")} (${commandLabel})`,
    indent(`${r.report}\n\nSaved as ${SAVED}, which is replayed first from now on; \`pnpm exec bombadil browser inspect ${SAVED}\` shows each state.`), page];
  const failed = (r: Extract<Explored, { kind: "failed" }>): Reported<"explore"> => [false, "explore", `${page}: ${r.why}`, indent(r.output), page];
  /** The saved trace, and test/__traces__/ and test/ if that leaves them empty. */
  const drop = () => {
    fs.rmSync(saved, { recursive: true, force: true });
    for (const dir of [path.dirname(saved), path.dirname(path.dirname(saved))]) if (fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
  };
  const resolved = fs.realpathSync(path.resolve(checking));
  let scratch: string | undefined;
  const ensureScratch = () => scratch ??= fs.mkdtempSync(path.join(os.tmpdir(), "spec-explore-"));
  const { explore: seconds } = profile(mode);
  const launch = plan.command ? { command: plan.command, script: plan.script, url: plan.url, readyPath: plan.readyPath } : undefined;
  const handleFresh = (fresh: Explored, output: string): Reported<"explore"> => {
    if (fresh.kind === "broke" && !signal?.aborted) {
      fs.rmSync(saved, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(saved), { recursive: true });
      if (fs.existsSync(output)) fs.cpSync(output, saved, { recursive: true });
    }
    return fresh.kind === "held" ? [true, "explore", `${page}: ${fresh.actions} actions in ${seconds} s broke no property of ${specification} (${commandLabel})`, "", page]
      : fresh.kind === "broke" ? broke(fresh, "breaks")
      : failed(fresh.kind === "failed" ? fresh : { kind: "failed", why: "Bombadil could not explore the page", output: fresh.output });
  };
  const runFresh = async (existingOrigin?: string): Promise<Reported<"explore">> => {
    const work = ensureScratch();
    const output = path.join(work, "run");
    const tmpDir = path.join(work, "tmp");
    const targetOrigin = existingOrigin ?? (!launch ? plan.url : undefined);
    const fresh = targetOrigin !== undefined
      ? await bombadil(root, bombadilExe, targetOrigin, { seconds }, output, tmpDir, specFile, signal)
      : await served(root, launch!, resolved, (origin) => bombadil(root, bombadilExe, origin, { seconds }, output, tmpDir, specFile, signal), (f) => f, signal);
    return handleFresh(fresh, output);
  };
  const runRemembered = async (existingOrigin?: string): Promise<Reported<"explore">> => {
    if (!launch || plan.url) return runFresh(existingOrigin);
    const explorer = installedPackages(bombadilExe, "@antithesishq/bombadil");
    if (plan.isTsLike) {
      const info = pageInputsInfo(root, mode, resolved, { script: plan.script, command: plan.command });
      if (info === undefined) return runFresh(existingOrigin);
      return withExploreTools(info.runsTools, () => remember(JSON.stringify([info.fingerprint, explorer, commandLabel, specFile, plan.url, plan.readyPath]), () => runFresh(existingOrigin), ([ok]) => ok && !signal?.aborted));
    }
    await loadTarget(plan.owner.lang);
    const fingerprint = nonTsExploreInputs(root, plan, mode);
    if (fingerprint === undefined) return runFresh(existingOrigin);
    return withExploreTools(false, () => remember(JSON.stringify([fingerprint, explorer, commandLabel]), () => runFresh(existingOrigin), ([ok]) => ok && !signal?.aborted));
  };
  try {
    if (fs.existsSync(saved)) {
      const work = ensureScratch();
      const tmpDir = path.join(work, "tmp");
      const replayOnOrigin = async (origin: string): Promise<Reported<"explore">[]> => {
        const again = await bombadil(root, bombadilExe, origin, { reproduce: saved }, path.join(work, "replay"), tmpDir, specFile, signal);
        if (signal?.aborted) return [];
        if (again.kind === "broke") return [broke(again, `still breaks, in the replay of ${SAVED},`)];
        if (again.kind === "failed") return [failed({ ...again, why: `${again.why}; ${SAVED} is kept, to be replayed when it can be` })];
        drop();
        const replayRow: Reported<"explore"> = [true, "explore", `${page}: the replay of ${SAVED} ${again.kind === "held" ? "breaks nothing now" : "no longer applies to the page"}, so it was removed`, "", page];
        return [replayRow, await runRemembered(origin)];
      };
      if (!launch && plan.url) return await replayOnOrigin(plan.url);
      return await served<Reported<"explore">[]>(
        root,
        launch!,
        resolved,
        replayOnOrigin,
        (f) => [failed({ ...f, why: `${f.why}; ${SAVED} is kept, to be replayed when it can be` })],
        signal,
      );
    }
    return [await runRemembered()];
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}
