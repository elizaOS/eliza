import fs from "node:fs";
import path from "node:path";
import { entry, recall, store, withTestsTools } from "../cache.ts";
import { cacheDirectory } from "../config.ts";
import { emitPythonOwner } from "../gen/python.ts";
import { lintPolyglotOwner } from "../lint-polyglot.ts";
import { exec, formatStamp, onPath, writeWhole } from "../run.ts";
import type { TestProfile } from "../testing/profile.ts";
import { digest, fileDigestIfExists } from "../util.ts";
import { probeToolVersion } from "./shared.ts";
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
  ".mypy_cache", "dist", "build", ".git", "node_modules",
] as const;
const PY_IGNORE_SET = new Set<string>(PY_IGNORE_DIRS);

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

function walkPythonFiles(dir: string, relBase: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const item of entries) {
    if (item.isDirectory()) {
      if (PY_IGNORE_SET.has(item.name) || item.name.startsWith(".")) continue;
      walkPythonFiles(path.join(dir, item.name), relBase ? `${relBase}/${item.name}` : item.name, out);
    } else if (item.isFile()) {
      const rel = relBase ? `${relBase}/${item.name}` : item.name;
      if (item.name.endsWith(".py") || item.name.endsWith(".pyi") || item.name === "_vibestack.semgrep.yml") {
        out.push(rel);
      }
    }
  }
}

function collectOwnerFiles(ownerDir: string): string[] {
  const files: string[] = [];
  for (const name of [...PY_MANIFESTS, ...PY_LOCKFILES, "pyrightconfig.json", "ruff.toml", ".ruff.toml"]) {
    if (fs.existsSync(path.join(ownerDir, name))) files.push(name);
  }
  walkPythonFiles(ownerDir, "", files);
  return [...new Set(files)].sort();
}

function computePythonFingerprint(ownerDir: string, kind: "types" | "tests" | "driver", mode: string): string | undefined {
  if (!fs.existsSync(ownerDir)) return undefined;
  const files = collectOwnerFiles(ownerDir);
  const parts = [`python-inputs-v2:${kind}:${mode}`];
  for (const rel of files) {
    const abs = path.join(ownerDir, rel);
    parts.push(`${rel}:${fileDigestIfExists(abs)}`);
  }
  return digest(parts.join("\n"));
}

function collectPythonStamps(root: string, ownerDir: string, clock?: { maxCtimeMs: number }): readonly [string, string][] {
  const out: [string, string][] = [];
  for (const rel of collectOwnerFiles(ownerDir)) {
    const abs = path.join(ownerDir, rel);
    try {
      const stat = fs.statSync(abs, { bigint: true });
      if (clock) {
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

function buildPythonEnv(ownerDir: string, extra?: Record<string, string>, root?: string): NodeJS.ProcessEnv {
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
  return env;
}

async function probeResolvedVersion(tool: ResolvedPyTool | undefined, cwd: string): Promise<string | undefined> {
  if (!tool) return undefined;
  return probeToolVersion(tool.exe, [...tool.prefix, "--version"], cwd);
}

const fingerprintCache = new Map<string, Promise<TargetFingerprint>>();
const MAX_FINGERPRINT_CACHE = 64;

function toolSignature(tool: ResolvedPyTool | undefined): string {
  return tool ? `${tool.exe}\0${tool.prefix.join(" ")}` : "";
}

async function fingerprintPython(ownerDir: string, root?: string): Promise<TargetFingerprint> {
  const cwd = fs.existsSync(ownerDir) ? ownerDir : process.cwd();
  const pyBin = resolvePythonExecutable(ownerDir, root);
  const uvBin = onPath("uv");
  const pyrightTool = resolvePythonTool("pyright", ownerDir, root);
  const ruffTool = resolvePythonTool("ruff", ownerDir, root);
  const semgrepBin = onPath("semgrep");
  const crosshairTool = resolvePythonTool("crosshair", ownerDir, root);
  const cacheKey = [
    pyBin ?? "",
    uvBin ?? "",
    toolSignature(pyrightTool),
    toolSignature(ruffTool),
    semgrepBin ?? "",
    toolSignature(crosshairTool),
  ].join("\x01");
  const cached = fingerprintCache.get(cacheKey);
  if (cached) return cached;
  const pending = (async (): Promise<TargetFingerprint> => {
    const [pyVer, uvVer, pyrightVer, ruffVer, semgrepVer, crosshairVer] = await Promise.all([
      probeToolVersion(pyBin, ["--version"], cwd),
      probeToolVersion(uvBin, ["--version"], cwd),
      probeResolvedVersion(pyrightTool, cwd),
      probeResolvedVersion(ruffTool, cwd),
      probeToolVersion(semgrepBin, ["--version"], cwd),
      probeResolvedVersion(crosshairTool, cwd),
    ]);
    const extra: Record<string, string> = {};
    if (uvVer) extra.uv = uvVer;
    if (pyrightVer) extra.pyright = pyrightVer;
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

async function replayPythonOwner(req: ReplayRequest): Promise<StageOutcome> {
  const testFile = path.join(req.ownerDir, "gen", "test_replay.py");
  if (!fs.existsSync(testFile)) {
    return { ok: false, summary: `no generated Python replay harness found at ${testFile}` };
  }
  const pyBin = resolvePythonExecutable(req.ownerDir, req.root);
  const directMain = Boolean(pyBin && fs.readFileSync(testFile, "utf8").includes('if __name__ == "__main__":'));
  const cmd = directMain ? undefined : resolvePytestCommand(req.ownerDir, req.root);
  if (!directMain && !cmd) {
    return { ok: false, summary: "pytest or python3 is not installed; cannot replay Python core" };
  }
  const lines = req.traces.map((trace) => wireJson({ spec: req.spec.name, trace }));
  const traceContent = `${lines.join("\n")}\n`;
  const traceHash = digest(traceContent);
  const fp = await fingerprintPython(req.ownerDir, req.root);
  const genInputs = computePythonFingerprint(path.join(req.ownerDir, "gen"), "tests", "normal");
  const relOwner = path.relative(req.root, req.ownerDir).replaceAll(path.sep, "/");
  const kept = genInputs
    ? await entry(req.root, "action", `py-replay:${relOwner}:${req.spec.name}`, {
      format: "py-replay-v1",
      fp: JSON.stringify(fp),
      inputs: genInputs,
      traceHash,
      wireRoundtrip: String(Boolean(req.wireRoundtrip)),
    }, false)
    : undefined;
  const okSummary = `generated Python agrees with Quint on ${req.traces.length} traces`;
  if (kept && recall<boolean>(req.memory, kept)) {
    return { ok: true, summary: `${okSummary} (cached)`, detail: "", cacheable: true };
  }

  const cacheDir = cacheDirectory(req.root);
  const traceFile = path.join(cacheDir, `replay-python-${req.spec.name}.jsonl`);
  writeWhole(traceFile, traceContent);

  const env = buildPythonEnv(req.ownerDir, {
    VIBESTACK_REPLAY_TRACES: traceFile,
    ...(req.wireRoundtrip ? { VIBESTACK_WIRE_ROUNDTRIP: "1" } : {}),
  }, req.root);
  const outcome = directMain
    ? await exec(pyBin!, ["-m", "gen.test_replay"], req.ownerDir, env, undefined, req.memory.actionSignal)
    : await exec(cmd!.exe, [...cmd!.prefix, "-q", "gen/test_replay.py"], req.ownerDir, env, undefined, req.memory.actionSignal);
  const detail = `${outcome.stdout}${outcome.stderr}${outcome.stopped ? `\n${outcome.stopped}` : ""}`.trim();
  const ok = outcome.status === 0 && !outcome.stopped;
  if (ok && kept) store(req.memory, kept, true);
  return {
    ok,
    summary: ok
      ? okSummary
      : `generated Python disagreed with Quint during replay for ${req.spec.name}`,
    detail,
    cacheable: ok,
  };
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
): Promise<{ kept: Awaited<ReturnType<typeof entry>> | undefined; cached?: StageOutcome; fp: TargetFingerprint }> {
  const fpKind = stage === "tests" ? "tests" : "types";
  const inputs = computePythonFingerprint(ownerDir, fpKind, mode);
  const fp = await fingerprintPython(ownerDir, root);
  const kept = !fresh && inputs !== undefined
    ? await (stage === "tests"
      ? withTestsTools(false, () => entry(root, stage, dirPrefix, { format, inputs, fp: JSON.stringify(fp) }, false))
      : entry(root, stage, dirPrefix, { format, inputs, fp: JSON.stringify(fp) }, false))
    : undefined;
  const hit = kept && recall<PythonStageCache>(memory, kept);
  return {
    kept,
    fp,
    ...(hit?.ok ? { cached: { ok: true, summary: hit.summary, detail: hit.detail, cacheable: true } } : {}),
  };
}

async function typecheckPythonOwner(req: TypecheckRequest): Promise<StageOutcome | undefined> {
  if (req.owner.stages.types === "skip") return undefined;
  const { kept, cached, fp } = await lookupPythonStageCache(
    req.root,
    "types",
    req.dirPrefix,
    "py-types-v2",
    req.ownerDir,
    "normal",
    req.memory,
  );
  if (cached) return cached;

  const env = buildPythonEnv(req.ownerDir, undefined, req.root);
  const pyrightDirs = ["src", "tests", "test", "gen"].filter((d) => fs.existsSync(path.join(req.ownerDir, d)));
  const userCodeDirs = ["src", "tests", "test"].filter((d) => fs.existsSync(path.join(req.ownerDir, d)));
  const ruffDirs = userCodeDirs.length ? userCodeDirs : pyrightDirs;
  const failures: string[] = [];
  const ran: string[] = [];

  const pyrightTool = resolvePythonTool("pyright", req.ownerDir, req.root);
  const ruffTool = resolvePythonTool("ruff", req.ownerDir, req.root);
  const semgrepBin = onPath("semgrep");
  const semgrepConfig = path.join(req.ownerDir, "gen", "_vibestack.semgrep.yml");
  const srcDir = path.join(req.ownerDir, "src");
  const runSemgrep = Boolean(semgrepBin && fp.extra?.semgrep && fs.existsSync(semgrepConfig) && fs.existsSync(srcDir));

  const [policy, pyrightRes, ruffRes, semgrepRes] = await Promise.all([
    lintPolyglotOwner(req.ownerDir, "python"),
    pyrightTool && pyrightDirs.length
      ? runToolStep(pyrightTool.exe, [...pyrightTool.prefix, ...pyrightDirs], req.ownerDir, env, req.memory.actionSignal)
      : Promise.resolve(undefined),
    ruffTool && ruffDirs.length
      ? runToolStep(ruffTool.exe, [...ruffTool.prefix, "check", ...ruffDirs], req.ownerDir, env, req.memory.actionSignal)
      : Promise.resolve(undefined),
    runSemgrep
      ? runToolStep(semgrepBin!, ["--config", "gen/_vibestack.semgrep.yml", "--error", "src"], req.ownerDir, env, req.memory.actionSignal)
      : Promise.resolve(undefined),
  ]);

  ran.push("policy");
  if (!policy.ok) {
    failures.push(`[policy]\n${policy.issues.map((i) => `${i.file}:${i.line} [${i.rule}] ${i.message}`).join("\n")}`);
  }

  if (req.owner.stages.types === "pyright" && !pyrightTool) {
    failures.push('[pyright]\npyright is not installed (required when stages.types is "pyright"). Install pyright (`uv add --dev pyright` or `npm i -g pyright`), or set `stages.types` to `"skip"`.');
  }
  if (pyrightTool && pyrightRes) {
    const missingTool = pyrightTool.viaUv && /No such file or directory|Failed to spawn|not found/i.test(pyrightRes.out);
    if (missingTool) {
      if (req.owner.stages.types === "pyright") {
        failures.push(`[pyright]\n${pyrightRes.out || 'pyright is not installed in uv environment (required when stages.types is "pyright"). Install pyright (`uv add --dev pyright`) or set `stages.types` to `"skip"`.'}`);
      }
    } else {
      ran.push("pyright");
      if (!pyrightRes.ok) failures.push(`[pyright]\n${pyrightRes.out}`);
    }
  }

  if (ruffTool && ruffRes) {
    if (!ruffTool.viaUv || !/No such file or directory|Failed to spawn/i.test(ruffRes.out)) {
      ran.push("ruff");
      if (!ruffRes.ok) failures.push(`[ruff]\n${ruffRes.out}`);
    }
  }

  if (semgrepRes) {
    ran.push("semgrep");
    if (!semgrepRes.ok) failures.push(`[semgrep]\n${semgrepRes.out}`);
  }

  const ok = failures.length === 0;
  const summary = ok
    ? `Python static checks passed (${ran.join(", ")})`
    : `Python static checks failed (${ran.join(", ")})`;
  const detail = failures.join("\n\n");
  if (ok && kept) {
    store(req.memory, kept, { ok, summary, detail } satisfies PythonStageCache);
  }
  return { ok, summary, detail, cacheable: ok };
}

function isPythonTestFile(relPosixPath: string): boolean {
  return /^tests?\/(?:.*\/)?(?:test_.*\.py|.*_test\.py)$/.test(relPosixPath);
}

async function runPythonTests(req: TestRequest): Promise<StageOutcome | undefined> {
  if (req.owner.stages.tests === "skip") return undefined;
  const allFiles = collectOwnerFiles(req.ownerDir);
  const testFiles = allFiles.filter((rel) => isPythonTestFile(rel));
  const genPropsPath = path.join(req.ownerDir, "gen", "test_properties.py");
  const hasGenProps = req.owner.faces.hypothesis !== false && fs.existsSync(genPropsPath);
  if (!testFiles.length && !hasGenProps) {
    return { ok: true, summary: "no Python test files found", cacheable: true };
  }
  const cmd = resolvePytestCommand(req.ownerDir, req.root);
  if (!cmd) {
    return { ok: false, summary: "pytest is not installed; cannot run Python test suite", cacheable: false };
  }
  const { kept, cached } = await lookupPythonStageCache(
    req.root,
    "tests",
    req.dirPrefix,
    "py-tests-v2",
    req.ownerDir,
    req.mode,
    req.memory,
    req.fresh,
  );
  if (cached) return cached;

  const env = buildPythonEnv(req.ownerDir, undefined, req.root);
  const testTargets: string[] = [];
  if (testFiles.length) {
    for (const dirName of ["tests", "test"]) {
      if (fs.existsSync(path.join(req.ownerDir, dirName))) testTargets.push(dirName);
    }
  }
  if (hasGenProps) testTargets.push("gen/test_properties.py");
  const args = [...cmd.prefix, "--ignore=gen/test_replay.py", ...testTargets];
  const r = await runToolStep(cmd.exe, args, req.ownerDir, env, req.memory.actionSignal);
  const totalFiles = testFiles.length + (hasGenProps ? 1 : 0);
  const summary = r.ok ? `Python tests passed (${totalFiles} test target${totalFiles === 1 ? "" : "s"})` : "Python tests failed";
  if (r.ok && kept) {
    store(req.memory, kept, { ok: true, summary, detail: r.out } satisfies PythonStageCache);
  }
  return { ok: r.ok, summary, detail: r.out, cacheable: r.ok };
}

async function verifyPythonOwner(req: VerifyRequest): Promise<StageOutcome | undefined> {
  if (req.owner.stages.verify !== "crosshair") return undefined;
  const srcDir = path.join(req.ownerDir, "src");
  if (!fs.existsSync(srcDir)) {
    return { ok: true, summary: "no src/ directory for CrossHair verification", cacheable: true };
  }
  const crosshairTool = resolvePythonTool("crosshair", req.ownerDir, req.root);
  if (!crosshairTool) {
    return { ok: false, summary: "crosshair is not installed; install crosshair-tool to run verify", cacheable: false };
  }
  const { kept, cached } = await lookupPythonStageCache(
    req.root,
    "action",
    `py-verify:${req.dirPrefix}`,
    "py-verify-crosshair-v1",
    req.ownerDir,
    "normal",
    req.memory,
  );
  if (cached) return cached;

  const r = await runToolStep(
    crosshairTool.exe,
    [...crosshairTool.prefix, "check", "src"],
    req.ownerDir,
    buildPythonEnv(req.ownerDir, undefined, req.root),
    req.memory.actionSignal,
  );
  const summary = r.ok ? "CrossHair symbolic verification passed" : "CrossHair found a contract counterexample";
  if (r.ok && kept) {
    store(req.memory, kept, { ok: true, summary, detail: r.out } satisfies PythonStageCache);
  }
  return {
    ok: r.ok,
    summary,
    detail: r.out,
    cacheable: r.ok,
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
