import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { entry, recall, store, withTestsTools } from "../cache.ts";
import { cacheDirectory, isRecord } from "../config.ts";
import { emitPythonOwner } from "../gen/python.ts";
import { lintPolyglotOwner } from "../lint-polyglot.ts";
import { hasPythonDirective, pythonContract } from "../python-contracts.ts";
import { exec, formatStamp, onPath, writeWhole } from "../run.ts";
import { parseJunitXml } from "../testing/junit.ts";
import type { TestProfile } from "../testing/profile.ts";
import { scanPythonTestDefs } from "../testing/python-evidence.ts";
import { digest, fileDigestIfExists, filesUnder, readSrc, type SrcFile } from "../util.ts";
import { missingReplayEvidence, type PreparedReplay, type ReplayItem, probeToolVersion, runGroupedReplayBatch } from "./shared.ts";
import { inheritedPytestFiles, isPythonInput, targetEnvironment } from "./stamps.ts";
import type {
  ReplayRequest,
  StageOutcome,
  TargetBackend,
  TargetFingerprint,
  TestRequest,
  TypecheckRequest,
  VerifyRequest,
} from "./types.ts";

const PY_EXTENSIONS = [".py", ".pyi"] as const;
const PY_MANIFESTS = ["pyproject.toml"] as const;
const PY_LOCKFILES = ["uv.lock", "poetry.lock", "requirements.txt"] as const;
const PY_IGNORE_DIRS = [
  ".venv", "venv", "__pycache__", ".pytest_cache", ".ruff_cache",
  ".mypy_cache", ".hypothesis", ".ty_cache", ".spec-cache", ".turbo",
  "dist", "build", ".git", "node_modules",
] as const;
const PY_IGNORE_SET = new Set<string>(PY_IGNORE_DIRS);
const PY_CONFIG_FILES = [
  "pyrightconfig.json", "ruff.toml", ".ruff.toml",
  "mypy.ini", ".mypy.ini", "ty.toml",
] as const;
const RUFF_BASELINE_SELECT = "E,F,B,S,UP,SIM,BLE,ARG,RUF";

interface PythonStageCache {
  readonly ok: boolean;
  readonly summary: string;
  readonly detail: string;
}

interface ResolvedPyTool {
  readonly exe: string;
  readonly prefix: string[];
  readonly viaUv: boolean;
}

function wireJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

interface PythonFiles {
  files: string[];
  cacheable: boolean;
}

function walkPythonFiles(dir: string, relBase: string, out: PythonFiles): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    out.cacheable = false;
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const item of entries) {
    if (PY_IGNORE_SET.has(item.name)) continue;
    const rel = relBase ? `${relBase}/${item.name}` : item.name;
    if (item.isDirectory()) {
      if (!item.name.startsWith(".")) walkPythonFiles(path.join(dir, item.name), rel, out);
    } else if (item.isSymbolicLink()) {
      const target = fs.statSync(path.join(dir, item.name), { throwIfNoEntry: false });
      if (isPythonInput(item.name) || target?.isDirectory()) out.cacheable = false;
      if (isPythonInput(item.name) && target?.isFile()) out.files.push(rel);
    } else if (item.isFile() && isPythonInput(item.name)) out.files.push(rel);
  }
}

function collectOwnerFiles(ownerDir: string, root?: string): PythonFiles {
  const files: string[] = [];
  if (root) files.push(...inheritedPytestFiles(root, ownerDir).map((file) => path.relative(ownerDir, file).replaceAll(path.sep, "/")));
  for (const name of [...PY_MANIFESTS, ...PY_LOCKFILES, ...PY_CONFIG_FILES]) {
    if (fs.existsSync(path.join(ownerDir, name))) files.push(name);
  }
  const out = { files, cacheable: !fs.lstatSync(ownerDir, { throwIfNoEntry: false })?.isSymbolicLink() };
  walkPythonFiles(ownerDir, "", out);
  return { files: [...new Set(files)].sort(), cacheable: out.cacheable };
}

function isPythonTestFile(relPosixPath: string): boolean {
  if (relPosixPath.startsWith("gen/") || isPythonDriverOrExploreFile(relPosixPath)) return false;
  return /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)$/.test(relPosixPath);
}

function isPythonDriverOrExploreFile(relPosixPath: string): boolean {
  return /(?:^|\/)(?:tests?\/drivers\/|driver_[^/]+\.py$)/.test(relPosixPath) || /^tests?\/bombadil\./.test(relPosixPath);
}

function computePythonFingerprint(ownerDir: string, kind: "types" | "tests" | "driver", mode: string, knownFiles?: PythonFiles): string | undefined {
  if (!fs.existsSync(ownerDir)) return undefined;
  const inputs = knownFiles ?? collectOwnerFiles(ownerDir);
  if (!inputs.cacheable) return undefined;
  let files = inputs.files;
  if (kind === "driver") {
    files = files.filter((rel) => !isPythonTestFile(rel));
  } else if (kind === "tests") {
    files = files.filter((rel) => !isPythonDriverOrExploreFile(rel));
  }
  const parts = [`python-inputs-v6:${kind}:${mode}`, targetEnvironment("python", kind === "tests")];
  for (const rel of files) {
    const abs = path.join(ownerDir, rel);
    parts.push(`${rel}:${fileDigestIfExists(abs)}`);
  }
  return digest(parts.join("\n"));
}

function collectPythonStamps(root: string, ownerDir: string, clock?: { maxCtimeMs: number }): readonly [string, string][] {
  const out: [string, string][] = [];
  for (const rel of collectOwnerFiles(ownerDir, root).files) {
    const abs = path.join(ownerDir, rel);
    try {
      const stat = fs.statSync(abs, { bigint: true });
      if (clock && !rel.startsWith("gen/")) {
        const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
        if (ctimeMs > clock.maxCtimeMs) clock.maxCtimeMs = ctimeMs;
      }
      out.push([path.relative(root, abs).replaceAll(path.sep, "/"), formatStamp(stat)]);
    } catch {
      continue;
    }
  }
  return out;
}

function executableInVenv(baseDir: string, tool: string): string | undefined {
  const binDir = process.platform === "win32" ? "Scripts" : "bin";
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidate = path.join(baseDir, ".venv", binDir, `${tool}${ext}`);
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return candidate;
  } catch {
    return undefined;
  }
}

function venvSitePackagesDir(venvDir: string): string | undefined {
  if (process.platform === "win32") {
    const winDir = path.join(venvDir, "Lib", "site-packages");
    return fs.existsSync(winDir) ? winDir : undefined;
  }
  const libDir = path.join(venvDir, "lib");
  if (!fs.existsSync(libDir)) return undefined;
  try {
    for (const item of fs.readdirSync(libDir, { withFileTypes: true })) {
      if (item.isDirectory() && item.name.startsWith("python")) {
        const sp = path.join(libDir, item.name, "site-packages");
        if (fs.existsSync(sp)) return sp;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readVenvDistVersion(venvDir: string, pkgName: string): string | undefined {
  const sp = venvSitePackagesDir(venvDir);
  if (!sp) return undefined;
  const norm = pkgName.toLowerCase().replaceAll("-", "_");
  try {
    for (const item of fs.readdirSync(sp)) {
      if (!item.endsWith(".dist-info")) continue;
      const lower = item.toLowerCase();
      if (!lower.startsWith(`${norm}-`)) continue;
      const meta = path.join(sp, item, "METADATA");
      if (!fs.existsSync(meta)) continue;
      const match = /^Version:\s*(.+)$/m.exec(fs.readFileSync(meta, "utf8"));
      if (match) return `${pkgName} ${match[1]!.trim()}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function hasPytestXdist(ownerDir: string, root?: string): boolean {
  for (const base of [ownerDir, ...(root && path.resolve(root) !== path.resolve(ownerDir) ? [root] : [])]) {
    const sp = venvSitePackagesDir(path.join(base, ".venv"));
    if (sp && fs.existsSync(path.join(sp, "xdist"))) return true;
  }
  return false;
}

function discoverPythonPackages(ownerDir: string): string[] {
  const pkgs: string[] = [];
  if (fs.existsSync(path.join(ownerDir, "src"))) pkgs.push("src");
  try {
    for (const item of fs.readdirSync(ownerDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (item.isFile() && item.name.endsWith(".py") && !isPythonTestFile(item.name) && item.name !== "conftest.py") {
        pkgs.push(`./${item.name}`);
      }
      if (!item.isDirectory() || PY_IGNORE_SET.has(item.name) || item.name.startsWith(".")) continue;
      if (item.name === "src" || item.name === "gen" || item.name === "tests" || item.name === "test" || item.name === "emulators" || item.name === "spec") continue;
      if (fs.existsSync(path.join(ownerDir, item.name, "__init__.py"))) pkgs.push(item.name);
    }
  } catch {
    return pkgs;
  }
  return pkgs;
}

function pyrightTomlConfig(text: string, checker: "pyright" | "basedpyright"): Record<string, unknown> | undefined {
  const { tool } = parseToml(text);
  if (!isRecord(tool)) return undefined;
  const section = tool[checker] ?? tool.pyright;
  return isRecord(section) ? section : undefined;
}

function omittedPythonInput(ownerDir: string, include: readonly unknown[] | undefined, exclude: readonly unknown[]): string | undefined {
  const inputs: PythonFiles = { files: [], cacheable: true };
  for (const dir of ["gen", "src", "tests", "test"]) walkPythonFiles(path.join(ownerDir, dir), dir, inputs);
  const matches = (file: string, pattern: unknown): boolean => {
    if (typeof pattern !== "string") return false;
    const glob = path.posix.normalize(pattern.trim().replaceAll("\\", "/")).replace(/\/+$/, "");
    return glob === "." || path.posix.matchesGlob(file, glob) || path.posix.matchesGlob(file, glob + "/**");
  };
  return inputs.files.find((file) => /\.pyi?$/.test(file) && (exclude.some((glob) => matches(file, glob))
    || (include !== undefined && !include.some((glob) => matches(file, glob)))));
}

function readPyrightConfig(ownerDir: string, checker: "pyright" | "basedpyright"): { error?: string; interpreter?: string } | undefined {
  const json = fs.existsSync(path.join(ownerDir, "pyrightconfig.json"));
  const file = json ? "pyrightconfig.json" : "pyproject.toml";
  const abs = path.join(ownerDir, file);
  if (!fs.existsSync(abs)) return undefined;
  try {
    const text = fs.readFileSync(abs, "utf8");
    const config = json ? JSON.parse(text) as Record<string, unknown> : pyrightTomlConfig(text, checker);
    if (config === undefined) return undefined;
    const mode = config.typeCheckingMode;
    if (mode !== "strict" && !(checker === "basedpyright" && mode === "all")) {
      return { error: `[${checker}]\n${file} must set typeCheckingMode to "strict" (got ${mode ? JSON.stringify(mode) : "unset/basic"}).` };
    }
    const include = Array.isArray(config.include) ? config.include : undefined;
    const exclude = [config.ignore, config.exclude].flatMap((value) => Array.isArray(value) ? value : []);
    if (exclude.some((entry) => typeof entry === "string" && /^(?:\.\/)?gen\/?$/.test(entry.trim().replaceAll("\\", "/")))) {
      return { error: `[${checker}]\n${file} must not ignore or exclude gen/. Restore generated modules to strict typechecking.` };
    }
    const omitted = omittedPythonInput(ownerDir, include, exclude);
    if (omitted) return { error: `[${checker}]\n${file} leaves ${omitted} unchecked. Include ${omitted.split("/")[0]}/ and remove matching ignore or exclude globs, then rerun vibestack check --only types.` };
    if (config.venv || config.venvPath || config.pythonPath || config.extends) return {};
    return { interpreter: executableInVenv(ownerDir, "python") ?? executableInVenv(ownerDir, "python3") };
  } catch (error) {
    return { error: `[${checker}]\nfailed to parse ${file}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function writeStrictPyrightConfig(root: string, ownerDir: string, dirs: readonly string[]): string {
  const absOwner = path.resolve(ownerDir);
  const absDirs = dirs.map((d) => path.resolve(absOwner, d));
  const extraPaths = [path.resolve(absOwner, "src"), absOwner].filter((p) => fs.existsSync(p));
  const hasVenv = fs.existsSync(path.join(absOwner, ".venv"));
  const cfg: Record<string, unknown> = {
    include: absDirs,
    exclude: [...PY_IGNORE_DIRS].map((d) => path.resolve(absOwner, d)),
    typeCheckingMode: "strict",
    extraPaths,
    reportMissingTypeStubs: "none",
    ...(hasVenv ? { venvPath: absOwner, venv: ".venv" } : {}),
  };
  const cfgPath = path.join(cacheDirectory(root), `pyright-strict-${digest(absOwner).slice(0, 10)}.json`);
  writeWhole(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
  return cfgPath;
}

function pyprojectMentions(ownerDir: string, tool: string): boolean {
  const pyproj = path.join(ownerDir, "pyproject.toml");
  if (!fs.existsSync(pyproj)) return false;
  try {
    return new RegExp(`\\b${tool.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(fs.readFileSync(pyproj, "utf8"));
  } catch {
    return false;
  }
}

function resolvePythonTool(tool: string, ownerDir: string, root?: string): ResolvedPyTool | undefined {
  const ownerVenv = executableInVenv(ownerDir, tool);
  if (ownerVenv) return { exe: ownerVenv, prefix: [], viaUv: false };
  if (root && path.resolve(root) !== path.resolve(ownerDir)) {
    const rootVenv = executableInVenv(root, tool);
    if (rootVenv) return { exe: rootVenv, prefix: [], viaUv: false };
  }
  const onPathBin = onPath(tool);
  if (onPathBin) return { exe: onPathBin, prefix: [], viaUv: false };
  const uvBin = onPath("uv");
  if (uvBin) {
    if (fs.existsSync(path.join(ownerDir, ".venv"))) {
      return { exe: uvBin, prefix: ["run", "--no-sync", tool], viaUv: true };
    }
    if (fs.existsSync(path.join(ownerDir, "uv.lock")) || pyprojectMentions(ownerDir, tool)) {
      return { exe: uvBin, prefix: ["run", tool], viaUv: true };
    }
  }
  return undefined;
}

function resolvePythonInterpreter(ownerDir: string, root?: string): ResolvedPyTool | undefined {
  const direct = executableInVenv(ownerDir, "python3") ?? executableInVenv(ownerDir, "python");
  if (direct) return { exe: direct, prefix: [], viaUv: false };
  if (root && path.resolve(root) !== path.resolve(ownerDir)) {
    const rootPy = executableInVenv(root, "python3") ?? executableInVenv(root, "python");
    if (rootPy) return { exe: rootPy, prefix: [], viaUv: false };
  }
  const onPathPy = onPath("python3") ?? onPath("python");
  if (onPathPy) return { exe: onPathPy, prefix: [], viaUv: false };
  const uvBin = onPath("uv");
  if (uvBin && fs.existsSync(path.join(ownerDir, ".venv"))) {
    return { exe: uvBin, prefix: ["run", "--no-sync", "python"], viaUv: true };
  }
  return undefined;
}

function resolvePytestCommand(ownerDir: string, root?: string): ResolvedPyTool | undefined {
  const direct = resolvePythonTool("pytest", ownerDir, root);
  if (direct) return direct;
  const venvPy = executableInVenv(ownerDir, "python3") ?? executableInVenv(ownerDir, "python");
  if (venvPy) return { exe: venvPy, prefix: ["-m", "pytest"], viaUv: false };
  const py3 = onPath("python3");
  if (py3) return { exe: py3, prefix: ["-m", "pytest"], viaUv: false };
  return undefined;
}

function resolvePythonExecutable(ownerDir: string, root?: string): string | undefined {
  const own = executableInVenv(ownerDir, "python3") ?? executableInVenv(ownerDir, "python");
  if (own) return own;
  if (root && path.resolve(root) !== path.resolve(ownerDir)) {
    const parent = executableInVenv(root, "python3") ?? executableInVenv(root, "python");
    if (parent) return parent;
  }
  return onPath("python3") ?? onPath("python");
}

export function buildPythonEnv(ownerDir: string, extra?: Record<string, string>, root?: string): NodeJS.ProcessEnv {
  const pathParts: string[] = [ownerDir];
  const srcDir = path.join(ownerDir, "src");
  if (fs.existsSync(srcDir)) pathParts.push(srcDir);
  if (process.env.PYTHONPATH) pathParts.push(process.env.PYTHONPATH);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONPATH: pathParts.join(path.delimiter),
    PYTHONPYCACHEPREFIX: path.join(cacheDirectory(root ?? ownerDir), "pycache"),
    ...extra,
  };
  delete env.PYTHONDONTWRITEBYTECODE;
  delete env.PYTHONOPTIMIZE;
  return env;
}

function runtimePycache() {
  return fs.mkdtempDisposableSync(path.join(os.tmpdir(), "vibestack-python-"));
}

async function probeResolvedVersion(
  tool: ResolvedPyTool | undefined,
  cwd: string,
  distPkg?: { ownerDir: string; root?: string; name: string },
): Promise<string | undefined> {
  if (!tool) return undefined;
  if (distPkg) {
    const venvDir = tool.viaUv ? path.join(distPkg.ownerDir, ".venv") : path.dirname(path.dirname(tool.exe));
    const fast = (tool.viaUv || fs.existsSync(path.join(venvDir, "pyvenv.cfg")))
      ? readVenvDistVersion(venvDir, distPkg.name)
      : undefined;
    if (fast || distPkg.name === "crosshair-tool") return fast;
  }
  return probeToolVersion(tool.exe, [...tool.prefix, "--version"], cwd);
}

const fingerprintCache = new Map<string, Promise<TargetFingerprint>>();
const MAX_FINGERPRINT_CACHE = 64;

function binStamp(bin: string | undefined): string {
  if (!bin) return "";
  try {
    return `${bin}@${formatStamp(fs.statSync(bin, { bigint: true }))}`;
  } catch {
    return bin;
  }
}

function toolSignature(tool: ResolvedPyTool | undefined): string {
  return tool ? `${binStamp(tool.exe)}\0${tool.prefix.join(" ")}` : "";
}

function resolvePipAuditBin(ownerDir: string, root?: string): string | undefined {
  const ownerVenv = executableInVenv(ownerDir, "pip-audit");
  if (ownerVenv) return ownerVenv;
  if (root && path.resolve(root) !== path.resolve(ownerDir)) {
    const rootVenv = executableInVenv(root, "pip-audit");
    if (rootVenv) return rootVenv;
  }
  return onPath("pip-audit");
}

interface PythonFingerprintScope {
  readonly types?: string;
  readonly lint?: boolean;
  readonly format?: boolean;
  readonly semgrep?: boolean;
  readonly verify?: string;
}

const DEFAULT_FP_SCOPE: PythonFingerprintScope = {
  types: "auto",
  lint: true,
  format: true,
  semgrep: true,
};

async function fingerprintPython(
  ownerDir: string,
  root?: string,
  scope: PythonFingerprintScope = DEFAULT_FP_SCOPE,
): Promise<TargetFingerprint> {
  const cwd = fs.existsSync(ownerDir) ? ownerDir : process.cwd();
  const pyBin = resolvePythonExecutable(ownerDir, root);
  const uvBin = onPath("uv");
  const typesMode = scope.types;
  const wantPyright = typesMode === "pyright" || typesMode === "auto";
  const wantBasedPyright = typesMode === "basedpyright";
  const wantTy = typesMode === "ty";
  const wantMypy = typesMode === "mypy";
  const wantRuff = Boolean(scope.lint || scope.format);
  const wantSemgrep = Boolean(scope.semgrep) && fs.existsSync(path.join(ownerDir, "gen", "_vibestack.semgrep.yml"));
  const wantCrosshair = scope.verify === "crosshair";

  const pyrightTool = wantPyright ? resolvePythonTool("pyright", ownerDir, root) : undefined;
  const basedpyrightTool = wantBasedPyright ? resolvePythonTool("basedpyright", ownerDir, root) : undefined;
  const tyTool = wantTy ? resolvePythonTool("ty", ownerDir, root) : undefined;
  const mypyTool = wantMypy ? resolvePythonTool("mypy", ownerDir, root) : undefined;
  const ruffTool = wantRuff ? resolvePythonTool("ruff", ownerDir, root) : undefined;
  const semgrepBin = wantSemgrep ? onPath("semgrep") : undefined;
  const crosshairTool = wantCrosshair ? resolvePythonTool("crosshair", ownerDir, root) : undefined;

  const cacheKey = [
    ownerDir,
    root ?? "",
    typesMode ?? "",
    String(wantRuff),
    String(wantSemgrep),
    String(wantCrosshair),
    binStamp(pyBin),
    binStamp(uvBin),
    toolSignature(pyrightTool),
    toolSignature(basedpyrightTool),
    toolSignature(tyTool),
    toolSignature(mypyTool),
    toolSignature(ruffTool),
    binStamp(semgrepBin),
    toolSignature(crosshairTool),
  ].join("\x01");
  const cached = fingerprintCache.get(cacheKey);
  if (cached) return cached;
  const pending = (async (): Promise<TargetFingerprint> => {
    const [pyVer, uvVer, pyrightVer, basedpyrightVer, tyVer, mypyVer, ruffVer, semgrepVer, crosshairVer] = await Promise.all([
      probeToolVersion(pyBin, ["--version"], cwd),
      probeToolVersion(uvBin, ["--version"], cwd),
      probeResolvedVersion(pyrightTool, cwd, { ownerDir, root, name: "pyright" }),
      probeResolvedVersion(basedpyrightTool, cwd, { ownerDir, root, name: "basedpyright" }),
      probeResolvedVersion(tyTool, cwd, { ownerDir, root, name: "ty" }),
      probeResolvedVersion(mypyTool, cwd, { ownerDir, root, name: "mypy" }),
      probeResolvedVersion(ruffTool, cwd, { ownerDir, root, name: "ruff" }),
      probeToolVersion(semgrepBin, ["--version"], cwd),
      probeResolvedVersion(crosshairTool, cwd, { ownerDir, root, name: "crosshair-tool" }),
    ]);
    const extra: Record<string, string> = {};
    if (uvVer) extra.uv = uvVer;
    if (pyrightVer) extra.pyright = pyrightVer;
    if (basedpyrightVer) extra.basedpyright = basedpyrightVer;
    if (tyVer) extra.ty = tyVer;
    if (mypyVer) extra.mypy = mypyVer;
    if (ruffVer) extra.ruff = ruffVer;
    if (semgrepVer) extra.semgrep = semgrepVer;
    if (crosshairVer) extra.crosshair = crosshairVer;
    return {
      id: "python",
      version: pyVer ?? "unknown",
      ...(Object.keys(extra).length ? { extra } : {}),
    };
  })();
  if (fingerprintCache.size >= MAX_FINGERPRINT_CACHE) fingerprintCache.clear();
  fingerprintCache.set(cacheKey, pending);
  pending.catch(() => fingerprintCache.delete(cacheKey));
  return pending;
}

const pythonReplayQueues = new Map<string, { items: ReplayItem[]; scheduled: boolean }>();

const DIRECT_REPLAY_SNIPPET = [
  "import sys",
  "from gen.test_replay import test_initial_invariants, replay_traces",
  "test_initial_invariants()",
  "if replay_traces(sys.stdin, sys.argv[1] == '1') != int(sys.argv[2]):",
  "    raise ValueError('incomplete Python replay')",
].join("\n");

async function runPythonReplayItems(items: readonly ReplayItem[]): Promise<void> {
  if (items.length === 0) return;
  const first = items[0]!.req;
  const pyCmd = resolvePythonInterpreter(first.ownerDir, first.root);
  if (!pyCmd) {
    for (const item of items) {
      item.resolve({ ok: false, summary: "python3 is not installed; cannot replay Python core" });
    }
    return;
  }

  const count = items.reduce((total, item) => total + item.req.traces.length, 0);
  using bytecode = runtimePycache();
  const outcome = await exec(
    pyCmd.exe,
    [...pyCmd.prefix, "-X", "utf8", "-c", DIRECT_REPLAY_SNIPPET, first.wireRoundtrip ? "1" : "0", String(count)],
    first.ownerDir,
    buildPythonEnv(first.ownerDir, { PYTHONPYCACHEPREFIX: bytecode.path }, first.root),
    items.map((i) => i.traceContent).join(""),
    first.memory.actionSignal,
  );
  const detail = `${outcome.stdout}${outcome.stderr}${outcome.stopped ? `\n${outcome.stopped}` : ""}`.trim();
  const ok = outcome.status === 0 && !outcome.stopped;
  if (ok) {
    for (const item of items) {
      if (item.kept) store(item.req.memory, item.kept, true);
      item.resolve({ ok: true, summary: item.okSummary, detail, cacheable: !!item.kept });
    }
    return;
  }

  if (items.length === 1) {
    items[0]!.resolve({
      ok: false,
      summary: `generated Python disagreed with Quint during replay for ${first.spec.name}`,
      detail,
      cacheable: false,
    });
    return;
  }

  for (const item of items) await runPythonReplayItems([item]);
}

async function preparePythonReplayItem(req: ReplayRequest, fingerprints?: Map<string, string>): Promise<PreparedReplay> {
  const missing = missingReplayEvidence(req);
  if (missing) return { immediate: missing };
  const testFile = path.join(req.ownerDir, "gen", "test_replay.py");
  if (!fs.existsSync(testFile)) {
    return { immediate: { ok: false, summary: `no generated Python replay harness found at ${testFile}. Run vibestack gen`, cacheable: false } };
  }
  const pyCmd = resolvePythonInterpreter(req.ownerDir, req.root);
  if (!pyCmd) {
    return { immediate: { ok: false, summary: "Python replay requires Python 3.12 or newer. Run uv sync in the Python owner", cacheable: false } };
  }
  const lines = req.traces.map((trace) => wireJson({ spec: req.spec.name, trace }));
  const traceContent = `${lines.join("\n")}\n`;
  const traceHash = digest(traceContent);
  const fp = await fingerprintPython(req.ownerDir, req.root, {});
  const genInputs = fingerprints?.get(req.ownerDir) ?? computePythonFingerprint(path.join(req.ownerDir, "gen"), "types", "normal");
  if (genInputs) fingerprints?.set(req.ownerDir, genInputs);
  const relOwner = path.relative(req.root, req.ownerDir).replaceAll(path.sep, "/");
  const kept = genInputs
    ? await entry(req.root, "action", `py-replay:${relOwner}:${req.spec.name}`, {
      format: "py-replay-v3",
      fp: JSON.stringify(fp),
      inputs: genInputs,
      traceHash,
      wireRoundtrip: String(Boolean(req.wireRoundtrip)),
    }, false)
    : undefined;
  const okSummary = `generated Python agrees with Quint on ${req.traces.length} traces`;
  if (kept && recall<boolean>(req.memory, kept)) {
    return { immediate: { ok: true, summary: `${okSummary} (cached)`, detail: "", cacheable: true } };
  }
  return { traceContent, kept, okSummary };
}

export async function replayPythonBatch(reqs: readonly ReplayRequest[]): Promise<StageOutcome[]> {
  const fingerprints = new Map<string, string>();
  return runGroupedReplayBatch(reqs, (req) => preparePythonReplayItem(req, fingerprints), runPythonReplayItems);
}

async function replayPythonOwner(req: ReplayRequest): Promise<StageOutcome> {
  const prep = await preparePythonReplayItem(req);
  if ("immediate" in prep) return prep.immediate;
  const key = `${path.resolve(req.ownerDir)}\0${Boolean(req.wireRoundtrip)}`;
  return new Promise<StageOutcome>((resolve) => {
    let queue = pythonReplayQueues.get(key);
    if (!queue) {
      queue = { items: [], scheduled: false };
      pythonReplayQueues.set(key, queue);
    }
    queue.items.push({ req, ...prep, resolve });
    if (!queue.scheduled) {
      queue.scheduled = true;
      setTimeout(() => {
        const active = pythonReplayQueues.get(key);
        pythonReplayQueues.delete(key);
        if (active && active.items.length > 0) {
          void runPythonReplayItems(active.items);
        }
      }, 0);
    }
  });
}

async function runToolStep(
  exe: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ ok: boolean; out: string }> {
  const r = await exec(exe, args, cwd, env, undefined, signal);
  const out = `${r.stdout}${r.stderr}${r.stopped ? `\n${r.stopped}` : ""}`.trim();
  return { ok: r.status === 0 && !r.stopped, out };
}

async function lookupPythonStageCache(
  root: string,
  stage: "types" | "tests" | "action",
  dirPrefix: string,
  format: string,
  ownerDir: string,
  mode: TestProfile,
  memory: TypecheckRequest["memory"],
  fresh = false,
  extraKey?: Record<string, string>,
  fpScope?: PythonFingerprintScope,
  files?: PythonFiles,
): Promise<{ kept: Awaited<ReturnType<typeof entry>> | undefined; cached?: StageOutcome; fp: TargetFingerprint }> {
  const fpKind = stage === "tests" ? "tests" : "types";
  const inputs = computePythonFingerprint(ownerDir, fpKind, mode, files);
  const fp = await fingerprintPython(ownerDir, root, fpScope);
  const kept = !fresh && inputs !== undefined
    ? await (stage === "tests"
      ? withTestsTools(false, () => entry(root, stage, dirPrefix, { format, inputs, fp: JSON.stringify(fp), ...extraKey }, false))
      : entry(root, stage, dirPrefix, { format, inputs, fp: JSON.stringify(fp), ...extraKey }, false))
    : undefined;
  const hit = kept && recall<PythonStageCache>(memory, kept);
  return {
    kept,
    fp,
    ...(hit?.ok ? { cached: { ok: true, summary: hit.summary, detail: hit.detail, cacheable: true } } : {}),
  };
}

const PIP_AUDIT_VULN_RE = /Found\s+\d+\s+known\s+vulnerabilit|GHSA-[a-z0-9-]+|CVE-\d{4}-\d+|PYSEC-\d{4}-\d+/i;
const PIP_AUDIT_OFFLINE_RE = /ConnectionError|MaxRetryError|Failed to establish a new connection|Temporary failure in name resolution|NameResolutionError|offline|unreachable|timed out|could not resolve|ServiceError/i;

function installPythonTool(pkg: string, stage: "types" | "tests" | "verify"): string {
  return `Run uv sync in the Python owner. If ${pkg} is undeclared, run uv add --dev ${pkg}. Then run vibestack check --only ${stage} from the project root.`;
}

function missingPythonChecker(name: string, detail?: string): { failure: string } {
  const pkg = name === "ruff-format" ? "ruff" : name;
  return { failure: `[${name}]\n${detail ? detail + "\n" : ""}${pkg} is unavailable. ${installPythonTool(pkg, "types")}` };
}

const MISSING_PYTHON_TOOL = /Failed to spawn|No module named (?:pytest|crosshair)|(?:error|caused by):.*No such file or directory/i;

async function auditPythonOwner(req: TypecheckRequest, required: boolean): Promise<StageOutcome | undefined> {
  const audit = resolvePipAuditBin(req.ownerDir, req.root);
  if (!audit) return required
    ? { ok: false, summary: "pip-audit is required for Python advisory verification", detail: installPythonTool("pip-audit", "verify"), cacheable: false }
    : undefined;
  const python = resolvePythonExecutable(req.ownerDir, req.root);
  const site = venvSitePackagesDir(path.join(req.ownerDir, ".venv"))
    ?? venvSitePackagesDir(path.join(req.root, ".venv"))
    ?? (python && venvSitePackagesDir(path.dirname(path.dirname(python))));
  if (required && !site && (!python || path.dirname(python) !== path.dirname(audit))) {
    return { ok: false, summary: "pip-audit cannot locate the project environment. Run uv sync first.", cacheable: false };
  }
  const args = site ? ["--path", site] : ["--local"];
  const report = await runToolStep(audit, args, req.ownerDir, buildPythonEnv(req.ownerDir, undefined, req.root), req.memory.actionSignal);
  const offline = !required && !report.ok && !PIP_AUDIT_VULN_RE.test(report.out) && PIP_AUDIT_OFFLINE_RE.test(report.out);
  return {
    ok: report.ok || offline,
    summary: `pip-audit ${report.ok ? "passed" : offline ? "skipped while offline" : "failed"}`,
    detail: report.ok || offline ? "" : `[pip-audit]\n${report.out}`,
    cacheable: false,
  };
}

async function typecheckPythonOwner(req: TypecheckRequest): Promise<StageOutcome | undefined> {
  if (req.owner.stages.types === "skip") return undefined;
  const [checks, audit] = await Promise.all([
    checkPythonSources(req),
    req.owner.stages.audit === "skip" || req.owner.stages.verify === "audit" ? undefined : auditPythonOwner(req, false),
  ]);
  if (!audit) return checks;
  return {
    ok: checks.ok && audit.ok,
    summary: `${checks.summary}, ${audit.summary}`,
    detail: [checks.detail, audit.detail].filter(Boolean).join("\n\n"),
    cacheable: false,
  };
}

async function checkPythonSources(req: TypecheckRequest): Promise<StageOutcome> {
  const typesMode = req.owner.stages.types;

  const frozen = Boolean(req.frozen);
  const skipLint = (req.owner.stages as { readonly lint?: string }).lint === "skip";
  const skipFormat = req.owner.stages.format === "skip";

  const { kept, cached, fp } = await lookupPythonStageCache(
    req.root,
    "types",
    req.dirPrefix,
    "py-types-v9",
    req.ownerDir,
    "normal",
    req.memory,
    false,
    {
      typesMode,
      environment: fileDigestIfExists(path.join(req.ownerDir, ".venv", "pyvenv.cfg")),
      skipLint: String(skipLint),
      skipFormat: String(skipFormat),
      frozen: String(frozen),
    },
    {
      types: typesMode,
      lint: !skipLint,
      format: !skipFormat,
      semgrep: true,
    },
  );
  if (cached) return cached;

  const env = buildPythonEnv(req.ownerDir, undefined, req.root);
  const pkgDirs = discoverPythonPackages(req.ownerDir);
  const existingExtra = (names: readonly string[]) => names.filter((d) => fs.existsSync(path.join(req.ownerDir, d)));
  const userCodeDirs = [...new Set([...pkgDirs, ...existingExtra(["tests", "test"])])];
  const pyrightDirs = [...new Set([...userCodeDirs, ...existingExtra(["gen"])])];
  const tyDirs = [...new Set([...userCodeDirs, ...existingExtra(["emulators", "gen"])])];
  const semgrepDirs = [...new Set([...userCodeDirs, ...existingExtra(["emulators"])])];
  const ruffDirs = userCodeDirs.length ? userCodeDirs : pyrightDirs;

  const runPolicyCheck = async (): Promise<{ ran: string; failure?: string }> => {
    const policy = await lintPolyglotOwner(req.ownerDir, "python");
    return {
      ran: "policy",
      ...(policy.ok ? {} : { failure: `[policy]\n${policy.issues.map((i) => `${i.file}:${i.line} [${i.rule}] ${i.message}`).join("\n")}` }),
    };
  };

  const runTypeChecker = async (): Promise<{ ran?: string; failure?: string }> => {
    if (typesMode === "ty") {
      const tyTool = resolvePythonTool("ty", req.ownerDir, req.root);
      if (!tyTool) return missingPythonChecker("ty");
      const targets = tyDirs.length ? tyDirs : pyrightDirs;
      if (!targets.length) return {};
      const venvArgs = fs.existsSync(path.join(req.ownerDir, ".venv")) ? ["--python", ".venv"] : [];
      const r = await runToolStep(tyTool.exe, [...tyTool.prefix, "check", ...venvArgs, ...targets], req.ownerDir, env, req.memory.actionSignal);
      if (!r.ok && tyTool.viaUv && MISSING_PYTHON_TOOL.test(r.out)) return missingPythonChecker("ty", r.out);
      return { ran: "ty", ...(r.ok ? {} : { failure: `[ty]\n${r.out}` }) };
    }

    if (typesMode === "basedpyright") {
      const bpTool = resolvePythonTool("basedpyright", req.ownerDir, req.root);
      if (!bpTool) return missingPythonChecker("basedpyright");
      const config = readPyrightConfig(req.ownerDir, "basedpyright");
      if (config?.error) return { ran: "basedpyright", failure: config.error };
      if (!config && !pyrightDirs.length) return {};
      const args = config
        ? [...bpTool.prefix, ...(config.interpreter ? ["--pythonpath", config.interpreter] : [])]
        : [...bpTool.prefix, "-p", writeStrictPyrightConfig(req.root, req.ownerDir, pyrightDirs)];
      const r = await runToolStep(bpTool.exe, args, req.ownerDir, env, req.memory.actionSignal);
      if (!r.ok && bpTool.viaUv && MISSING_PYTHON_TOOL.test(r.out)) return missingPythonChecker("basedpyright", r.out);
      return { ran: "basedpyright", ...(r.ok ? {} : { failure: `[basedpyright]\n${r.out}` }) };
    }

    if (typesMode === "mypy") {
      const mypyTool = resolvePythonTool("mypy", req.ownerDir, req.root);
      if (!mypyTool) return missingPythonChecker("mypy");
      const targets = pyrightDirs;
      if (!targets.length) return {};
      const r = await runToolStep(mypyTool.exe, [...mypyTool.prefix, "--strict", ...targets], req.ownerDir, env, req.memory.actionSignal);
      if (!r.ok && mypyTool.viaUv && MISSING_PYTHON_TOOL.test(r.out)) return missingPythonChecker("mypy", r.out);
      return { ran: "mypy", ...(r.ok ? {} : { failure: `[mypy]\n${r.out}` }) };
    }

    const pyrightTool = resolvePythonTool("pyright", req.ownerDir, req.root);
    if (!pyrightTool) return missingPythonChecker("pyright");
    const config = readPyrightConfig(req.ownerDir, "pyright");
    if (config?.error) return { ran: "pyright", failure: config.error };
    if (!config && !pyrightDirs.length) return {};
    const pyrightArgs = config
      ? [...pyrightTool.prefix, ...(config.interpreter ? ["--pythonpath", config.interpreter] : [])]
      : [...pyrightTool.prefix, "-p", writeStrictPyrightConfig(req.root, req.ownerDir, pyrightDirs)];
    const r = await runToolStep(pyrightTool.exe, pyrightArgs, req.ownerDir, env, req.memory.actionSignal);
    if (!r.ok && pyrightTool.viaUv && MISSING_PYTHON_TOOL.test(r.out)) return missingPythonChecker("pyright", r.out);
    return { ran: "pyright", ...(r.ok ? {} : { failure: `[pyright]\n${r.out}` }) };
  };

  const ruffTool = (!skipLint || !skipFormat) && ruffDirs.length ? resolvePythonTool("ruff", req.ownerDir, req.root) : undefined;

  const runRuffLint = async (): Promise<{ ran?: string; failure?: string }> => {
    if (skipLint || !ruffDirs.length) return {};
    if (!ruffTool) return missingPythonChecker("ruff");
    const ruffArgs = userCodeDirs.length
      ? [
          ...ruffTool.prefix,
          "check",
          "--extend-select",
          RUFF_BASELINE_SELECT,
          "--extend-per-file-ignores",
          "tests/**:S101",
          "--extend-per-file-ignores",
          "tests/**:ARG",
          "--extend-per-file-ignores",
          "tests/**:S105",
          "--extend-per-file-ignores",
          "test/**:S101",
          "--extend-per-file-ignores",
          "test/**:ARG",
          "--extend-per-file-ignores",
          "test/**:S105",
          ...userCodeDirs,
        ]
      : [...ruffTool.prefix, "check", "--select", "E4,E7,E9,F", ...ruffDirs];
    const r = await runToolStep(ruffTool.exe, ruffArgs, req.ownerDir, env, req.memory.actionSignal);
    if (!r.ok && ruffTool.viaUv && MISSING_PYTHON_TOOL.test(r.out)) return missingPythonChecker("ruff", r.out);
    return { ran: "ruff", ...(r.ok ? {} : { failure: `[ruff]\n${r.out}` }) };
  };

  const runRuffFormat = async (): Promise<{ ran?: string; failure?: string }> => {
    if (skipFormat || !userCodeDirs.length) return {};
    if (!ruffTool) return missingPythonChecker("ruff-format");
    const r = await runToolStep(ruffTool.exe, [...ruffTool.prefix, "format", "--check", ...userCodeDirs], req.ownerDir, env, req.memory.actionSignal);
    if (!r.ok && ruffTool.viaUv && MISSING_PYTHON_TOOL.test(r.out)) return missingPythonChecker("ruff-format", r.out);
    return { ran: "ruff-format", ...(r.ok ? {} : { failure: `[ruff-format]\n${r.out}` }) };
  };

  const runSemgrep = async (): Promise<{ ran?: string; failure?: string }> => {
    const semgrepBin = onPath("semgrep");
    const semgrepConfig = path.join(req.ownerDir, "gen", "_vibestack.semgrep.yml");
    if (!semgrepBin || !fp.extra?.semgrep || !fs.existsSync(semgrepConfig) || !semgrepDirs.length) return {};
    const r = await runToolStep(semgrepBin, ["--config", "gen/_vibestack.semgrep.yml", "--error", ...semgrepDirs], req.ownerDir, env, req.memory.actionSignal);
    return { ran: "semgrep", ...(r.ok ? {} : { failure: `[semgrep]\n${r.out}` }) };
  };

  const runUvLockCheck = async (): Promise<{ ran?: string; failure?: string }> => {
    if (!frozen || !fs.existsSync(path.join(req.ownerDir, "uv.lock"))) return {};
    const uvBin = onPath("uv");
    if (!uvBin) {
      return {
        ran: "uv-lock",
        failure: "[uv-lock]\nInstall uv and rerun vibestack check --only types --frozen to verify uv.lock.",
      };
    }
    const r = await runToolStep(uvBin, ["lock", "--check"], req.ownerDir, env, req.memory.actionSignal);
    return { ran: "uv-lock", ...(r.ok ? {} : { failure: `[uv-lock]\n${r.out}\nRun uv lock in the Python owner, review the diff, then rerun vibestack check --only types --frozen.` }) };
  };

  const checks = await Promise.all([
    runPolicyCheck(),
    runTypeChecker(),
    runRuffLint(),
    runRuffFormat(),
    runSemgrep(),
    runUvLockCheck(),
  ]);

  const ran: string[] = [];
  const failures: string[] = [];
  for (const check of checks) {
    if (check.ran) ran.push(check.ran);
    if (check.failure) failures.push(check.failure);
  }

  const ok = failures.length === 0;
  const summary = ok
    ? `Python static checks passed (${ran.join(", ")})`
    : `Python static checks failed (${ran.join(", ")})`;
  const detail = failures.join("\n\n");
  if (ok && kept) {
    store(req.memory, kept, { ok, summary, detail } satisfies PythonStageCache);
  }
  return { ok, summary, detail, cacheable: ok && !!kept };
}

const pytestCollectionPlugin = (root: string) => String.raw`
import json, os, shlex, sys
from pathlib import Path

base = Path.cwd()
root = Path(${JSON.stringify(root)})
venv = (sys.prefix + os.sep, str(Path(sys.prefix).resolve()) + os.sep) if sys.prefix != sys.base_prefix else ()
dropped = set()
passed = set()

def relative(path):
    return os.path.relpath(path, base).replace(os.sep, "/")

def pytest_deselected(items):
    dropped.update(relative(item.path) for item in items)

def pytest_runtest_logreport(report):
    if report.when == "call" and report.passed:
        passed.add(report.nodeid)

def pytest_sessionfinish(session):
    config = session.config
    opts = [*shlex.split(os.getenv("PYTEST_ADDOPTS", "")), *config.getini("addopts")]
    paths = {root, *config.getini("pythonpath"), *map(Path, os.getenv("PYTHONPATH", "").split(os.pathsep))}
    projects = tuple(str(p) + os.sep for path in paths for p in (path, Path(path).resolve()))
    imports = set()
    for module in tuple(sys.modules.values()):
        file = getattr(module, "__file__", None)
        if isinstance(file, str) and file != __file__ and file.endswith(".py") and file.startswith(projects) and not file.startswith(venv):
            imports.add(relative(Path(file).resolve()))
    receipt = dict(
        passed=sorted({relative(item.path) for item in session.items if item.nodeid in passed}),
        files=sorted({relative(item.path) for item in session.items}),
        imports=sorted(imports),
        dropped=sorted(dropped),
        config=relative(config.inipath) if config.inipath else "",
        volatile=bool(config.getoption("lf", False) or config.getoption("stepwise", False) or any(arg.startswith("@") for arg in opts)),
    )
    Path(__file__).with_suffix(f".{os.getpid()}.json").write_text(json.dumps(receipt), encoding="utf-8")
`;

function pytestCollection(dir: string, plugin: string, inputs: readonly string[]) {
  const files = new Set<string>();
  const dropped = new Set<string>();
  const passed = new Set<string>();
  const known = new Set(inputs.filter((file) => !isPythonDriverOrExploreFile(file)));
  let cacheable = true;
  for (const file of fs.readdirSync(dir)) {
    if (!file.startsWith(plugin + ".") || !file.endsWith(".json")) continue;
    const record: unknown = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    if (!isRecord(record) || typeof record.config !== "string" || typeof record.volatile !== "boolean"
        || !Array.isArray(record.passed) || !Array.isArray(record.files) || !Array.isArray(record.dropped)
        || !Array.isArray(record.imports) || ![...record.files, ...record.dropped, ...record.passed, ...record.imports].every((item) => typeof item === "string")) {
      throw new Error("Invalid pytest collection report");
    }
    for (const item of record.files) files.add(item);
    for (const item of record.dropped) dropped.add(item);
    for (const item of record.passed) passed.add(item);
    if (record.volatile || (record.config && !known.has(record.config)) || record.imports.some((file) => !known.has(file))) cacheable = false;
  }
  if ([...files].some((file) => !known.has(file))) cacheable = false;
  return { files, dropped, passed, cacheable };
}

async function runPythonTests(req: TestRequest): Promise<StageOutcome | undefined> {
  if (req.owner.stages.tests === "skip") return undefined;
  const inputs = collectOwnerFiles(req.ownerDir, req.root);
  const allFiles = inputs.files;
  const testFiles = allFiles.filter((rel) => isPythonTestFile(rel));
  const genPropsPath = path.join(req.ownerDir, "gen", "test_properties.py");
  const hasGenProps = req.owner.faces.hypothesis !== false && fs.existsSync(genPropsPath);
  if (!testFiles.length && !hasGenProps) {
    return { ok: true, summary: "no Python test files found", cacheable: inputs.cacheable };
  }
  const cmd = resolvePytestCommand(req.ownerDir, req.root);
  if (!cmd) {
    return { ok: false, summary: "pytest is unavailable", detail: installPythonTool("pytest", "tests"), cacheable: false };
  }
  const totalFiles = testFiles.length + (hasGenProps ? 1 : 0);
  const workers = Math.min(totalFiles, req.maxWorkers && req.maxWorkers > 0 ? req.maxWorkers : os.availableParallelism());
  const xdist = workers > 1 && hasPytestXdist(req.ownerDir, req.root);
  const { kept, cached } = await lookupPythonStageCache(
    req.root,
    "tests",
    req.dirPrefix,
    "py-tests-v7",
    req.ownerDir,
    req.mode,
    req.memory,
    req.fresh,
    {
      command: toolSignature(cmd),
      properties: String(hasGenProps),
      xdist: String(xdist),
    },
    {},
    inputs,
  );
  if (cached) return cached;

  using bytecode = runtimePycache();
  const plugin = `vibestack_collection_${digest(bytecode.path).slice(0, 16)}`;
  fs.writeFileSync(path.join(bytecode.path, `${plugin}.py`), pytestCollectionPlugin(req.root));
  const env = buildPythonEnv(
    req.ownerDir,
    { PYTHONPYCACHEPREFIX: bytecode.path, ...(req.mode === "nightly" ? { VIBESTACK_NIGHTLY: "1" } : {}) },
    req.root,
  );
  env.PYTHONPATH = bytecode.path + path.delimiter + env.PYTHONPATH;
  const testTargets: string[] = [];
  if (testFiles.length) {
    for (const dirName of ["tests", "test"]) {
      if (fs.existsSync(path.join(req.ownerDir, dirName))) testTargets.push(dirName);
    }
  }
  for (const file of testFiles) if (!/^tests?\//.test(file)) testTargets.push(file);
  if (hasGenProps) testTargets.push("gen/test_properties.py");
  const xdistArgs = xdist ? ["-n", String(workers), "--dist=loadfile"] : [];
  const ignored = allFiles.filter((file) => /^tests?\/.*\.py$/.test(file) && isPythonDriverOrExploreFile(file));
  const reportPath = path.join(bytecode.path, "pytest.xml");
  const args = [
    ...cmd.prefix, "-p", plugin, "-q", "--no-header", ...xdistArgs, "--ignore=gen/test_replay.py", `--junitxml=${reportPath}`,
    ...ignored.map((file) => `--ignore=${file}`), "--", ...testTargets,
  ];
  const r = await runToolStep(cmd.exe, args, req.ownerDir, env, req.memory.actionSignal);
  if (!r.ok && (cmd.viaUv ? MISSING_PYTHON_TOOL.test(r.out) : /No module named pytest\s*$/.test(r.out))) {
    return { ok: false, summary: "pytest is unavailable", detail: `${r.out}\n${installPythonTool("pytest", "tests")}`, cacheable: false };
  }
  let cacheable = false;
  if (r.ok) {
    const collection = pytestCollection(bytecode.path, plugin, allFiles);
    cacheable = inputs.cacheable && collection.cacheable;
    const cases = fs.existsSync(reportPath) ? parseJunitXml(fs.readFileSync(reportPath, "utf8")) : [];
    const executed = collection.passed.size > 0 && cases.some((item) => item.status === "passed");
    const generated = collection.passed.has("gen/test_properties.py");
    if (cases.some((item) => item.status === "failed") || !executed ||
        (hasGenProps && !generated) || (testFiles.length && !testFiles.some((file) => collection.passed.has(file)))) {
      const missing = !executed ? "tests" : hasGenProps && !generated ? "generated properties" : "project tests";
      return {
        ok: false,
        summary: `pytest did not confirm passing ${missing}`,
        detail: `Check PYTEST_ADDOPTS and pytest configuration for collection-only or setup-only mode, skipped tests or filters. Rerun vibestack check --only tests.\n${r.out}`,
        cacheable: false,
      };
    }
    for (const file of testFiles) {
      if (collection.files.has(file)) continue;
      const lines = fs.readFileSync(path.join(req.ownerDir, file), "utf8").split(/\r?\n/);
      if (scanPythonTestDefs(lines).some((test) => !test.inactive)) collection.dropped.add(file);
    }
    if (collection.dropped.size) {
      return {
        ok: false,
        summary: "pytest omitted tests from the full run",
        detail: `Remove filters from PYTEST_ADDOPTS or pytest configuration and rerun vibestack check --only tests.\n${[...collection.dropped].sort().join("\n")}`,
        cacheable: false,
      };
    }
  }
  const summary = r.ok ? `Python tests passed (${totalFiles} test target${totalFiles === 1 ? "" : "s"})` : "Python tests failed";
  if (cacheable && kept) {
    store(req.memory, kept, { ok: true, summary, detail: r.out } satisfies PythonStageCache);
  }
  return { ok: r.ok, summary, detail: r.out, cacheable };
}

async function verifyPythonOwner(req: VerifyRequest): Promise<StageOutcome | undefined> {
  if (req.owner.stages.verify === "audit") return auditPythonOwner(req, true);
  if (req.owner.stages.verify !== "crosshair") return undefined;
  const verifyDirs = discoverPythonPackages(req.ownerDir);
  if (!verifyDirs.length) {
    return { ok: false, summary: "no Python sources for CrossHair verification. Add a contracted function under src/", cacheable: false };
  }
  const crosshairTool = resolvePythonTool("crosshair", req.ownerDir, req.root);
  if (!crosshairTool) {
    return { ok: false, summary: "CrossHair is unavailable", detail: installPythonTool("crosshair-tool", "verify"), cacheable: false };
  }
  const src = path.resolve(req.ownerDir, "src") + path.sep;
  let sources: readonly SrcFile[];
  try {
    sources = req.srcFiles ?? (fs.existsSync(src) ? readSrc(req.root) : []);
  } catch (error) {
    return { ok: false, summary: "Cannot translate Python contracts for CrossHair", detail: error instanceof Error ? error.message : String(error), cacheable: false };
  }
  const contracts = sources.flatMap(({ file, code, python }) => python && path.resolve(req.root, file).startsWith(src)
    ? [{ file, code, python, hash: digest(code) }] : []);
  const snapshot = new Set(contracts.map(({ file }) => file));
  const drift = (): StageOutcome | undefined => {
    const changed = (file: string) => ({ ok: false, summary: `${file} changed during contract verification. Rerun vibestack check`, cacheable: false });
    for (const { file, code, hash } of contracts) {
      const current = fileDigestIfExists(path.resolve(req.root, file));
      if (current !== hash && current !== digest("\uFEFF" + code)) return changed(file);
    }
    for (const file of filesUnder(req.root, path.relative(req.root, src))) {
      if (!file.endsWith(".py") || snapshot.has(file)) continue;
      try {
        const bytes = fs.readFileSync(path.resolve(req.root, file));
        if (!hasPythonDirective(bytes)) continue;
        const code = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (pythonContract(req.root, req.ownerDir, file, code)) return changed(file);
      } catch {
        return changed(file);
      }
    }
    return undefined;
  };
  const checkerDir = crosshairTool.viaUv ? path.join(req.ownerDir, ".venv") : path.dirname(path.dirname(crosshairTool.exe));
  const checker = readVenvDistVersion(checkerDir, "crosshair-tool");
  const solver = readVenvDistVersion(checkerDir, "z3-solver");
  const identifiable = Boolean(checker && solver);
  const { kept, cached } = await lookupPythonStageCache(
    req.root,
    "action",
    `py-verify:${req.dirPrefix}`,
    "py-verify-crosshair-v4",
    req.ownerDir,
    "normal",
    req.memory,
    !identifiable,
    {
      command: toolSignature(crosshairTool),
      checker: checker ?? "",
      solver: solver ?? "",
      contracts: digest(JSON.stringify(contracts.map(({ file, hash, python }) => [file, hash, python.crosshair, python.clauses]))),
    },
    { verify: "crosshair" },
  );
  const outcome = drift() ?? cached;
  if (outcome) return outcome;

  using bytecode = runtimePycache();
  const locations = new Map<string, string>();
  const expected = new Set<string>();
  const scratch = fs.realpathSync(bytecode.path);
  for (const { file, python } of contracts) {
    const target = path.join(scratch, `vibestack_contract_${digest(file).slice(0, 16)}.py`);
    fs.writeFileSync(target, python.crosshair);
    verifyDirs.push(target);
    for (const [line, origin, post] of python.clauses) {
      const key = `${target}:${line}`;
      locations.set(key, `${file}:${origin}`);
      if (post) expected.add(key);
    }
  }
  const r = await runToolStep(
    crosshairTool.exe,
    [...crosshairTool.prefix, "check", "--report_all", ...verifyDirs],
    req.ownerDir,
    buildPythonEnv(req.ownerDir, { PYTHONPYCACHEPREFIX: bytecode.path }, req.root),
    req.memory.actionSignal,
  );
  if (!r.ok && crosshairTool.viaUv && MISSING_PYTHON_TOOL.test(r.out)) {
    return { ok: false, summary: "CrossHair is unavailable", detail: `${r.out}\n${installPythonTool("crosshair-tool", "verify")}`, cacheable: false };
  }
  const changed = drift();
  if (changed) return changed;
  let confirmed = 0;
  const reports = r.out.split(/\r?\n/).filter(Boolean).map((line) => {
    const match = /^(.+:\d+): (.*)$/.exec(line);
    if (!match) return line;
    const [, key, message] = match;
    if (message === "info: Confirmed over all paths.") {
      confirmed++;
      expected.delete(key!);
    }
    return `${locations.get(key!) ?? key}: ${message}`;
  });
  const ok = r.ok && confirmed > 0 && confirmed === reports.length && expected.size === 0;
  for (const key of expected) reports.push(`${locations.get(key)}: CrossHair did not confirm this #@ ensures clause`);
  if (!ok && !confirmed && r.ok && !expected.size) {
    reports.push("Add a #@ ensures clause before the first statement of a pure function in src/ or use a native CrossHair postcondition.");
  }
  const detail = reports.join("\n");
  const summary = ok
    ? `CrossHair confirmed ${confirmed} contract condition${confirmed === 1 ? "" : "s"}`
    : !r.ok ? "CrossHair contract check failed"
      : "CrossHair requires checkable contracts and confirmation of every reported condition";
  if (ok && kept) {
    store(req.memory, kept, { ok: true, summary, detail } satisfies PythonStageCache);
  }
  return {
    ok,
    summary,
    detail,
    cacheable: ok && !!kept,
  };
}

export const pythonTarget: TargetBackend = {
  id: "python",
  label: "Python",
  mode: "native-core",
  extensions: PY_EXTENSIONS,
  manifestFiles: PY_MANIFESTS,
  lockFiles: PY_LOCKFILES,
  ignoreDirs: PY_IGNORE_DIRS,
  emitOwner: emitPythonOwner,
  replay: replayPythonOwner,
  typecheck: typecheckPythonOwner,
  runTests: runPythonTests,
  verify: verifyPythonOwner,
  fingerprint: fingerprintPython,
  fastStamps: collectPythonStamps,
  inputFingerprint: computePythonFingerprint,
  isTestFile: isPythonTestFile,
};
