import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, type ResolvedVibestackConfig } from "./config.ts";
import { cargoHasUniffiFeature, detectNativeMode, findUniffiCrateDir } from "./device-native.ts";
import { exec, onPath, parseCommandString } from "./run.ts";
import { packageScripts } from "./util.ts";

export function bosAppTextWritten(value: string): boolean {
  return value.replace(/(?:\p{Cc}|\p{Cf}|\p{Cs}|\p{Co}|\p{Cn}|\p{M}|\p{Default_Ignorable_Code_Point}|[\u11a7\u11ff\u{16fe4}]|[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u180f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\ufffc\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}])/gu, "").trim().length > 0;
}

export interface PackageStep {
  readonly target: string;
  readonly owner: string;
  readonly label: string;
  readonly kind: "command" | "verify-manifest";
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly expectedArtifacts?: readonly string[];
  readonly manifestPath?: string;
}

export interface PackageStepResult {
  readonly step: PackageStep;
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly artifacts: readonly string[];
  readonly output?: string;
}

export interface PackageReport {
  readonly ok: boolean;
  readonly root: string;
  readonly dryRun: boolean;
  readonly steps: readonly PackageStepResult[];
}

export interface PlanPackageOptions {
  readonly owner?: string;
  readonly target?: string;
  readonly hasBin?: (name: string) => boolean;
}

export interface RunPackageOptions extends PlanPackageOptions {
  readonly dryRun?: boolean;
  readonly runCommand?: (step: PackageStep) => Promise<{ ok: boolean; exitCode: number; output: string }>;
}

const PACKAGE_USAGE = "usage: vibestack package [<dir>] [--owner <name>] [--target <lang>] [--dry-run] [--json]";

const isFile = (filePath: string): boolean => Boolean(fs.statSync(filePath, { throwIfNoEntry: false })?.isFile());
const isDir = (dirPath: string): boolean => Boolean(fs.statSync(dirPath, { throwIfNoEntry: false })?.isDirectory());

function findBosAppManifests(dir: string): string[] {
  const found: string[] = [];
  for (const rel of ["bos.app.ts", path.join("apps", "app", "bos.app.ts")]) {
    const candidate = path.join(dir, rel);
    if (isFile(candidate)) found.push(candidate);
  }
  const pluginsDir = path.join(dir, "plugins");
  if (isDir(pluginsDir)) {
    for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(pluginsDir, entry.name, "src", "bos.app.ts");
      if (isFile(candidate)) found.push(candidate);
    }
  }
  return found;
}

function findSolidityDeployScripts(cwd: string): string[] {
  const scriptDir = path.join(cwd, "script");
  if (!isDir(scriptDir)) return [];
  return fs.readdirSync(scriptDir)
    .filter((name) => name.endsWith(".s.sol") && isFile(path.join(scriptDir, name)))
    .sort()
    .map((name) => `script/${name}`);
}

function cargoIsWorkspace(cwd: string): boolean {
  const manifest = path.join(cwd, "Cargo.toml");
  if (!isFile(manifest)) return false;
  try {
    return /^\s*\[workspace\]/m.test(fs.readFileSync(manifest, "utf8"));
  } catch {
    return false;
  }
}

function resolveCargoTargetRoot(cwd: string, resolvedRoot: string): string {
  const envTarget = process.env.CARGO_TARGET_DIR?.trim();
  if (envTarget) return path.resolve(cwd, envTarget);
  for (let cur = path.resolve(cwd); ; cur = path.dirname(cur)) {
    if (cargoIsWorkspace(cur)) return path.join(cur, "target");
    if (cur === resolvedRoot || path.dirname(cur) === cur) break;
  }
  return path.join(cwd, "target");
}

function cargoArtifactPattern(cwd: string, resolvedRoot: string, subPattern: string): string {
  const targetDir = resolveCargoTargetRoot(cwd, resolvedRoot);
  const rel = path.relative(cwd, targetDir).replaceAll(path.sep, "/");
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return `${targetDir.replaceAll(path.sep, "/")}/${subPattern}`;
  }
  return `${rel}/${subPattern}`;
}

function findAnchorRootForOwner(cwd: string, resolvedRoot: string, lang?: string): string | undefined {
  if (isFile(path.join(cwd, "Anchor.toml"))) return cwd;
  if (lang === "solana") {
    for (let cur = path.resolve(cwd); ; cur = path.dirname(cur)) {
      if (isFile(path.join(cur, "Anchor.toml"))) return cur;
      if (cur === resolvedRoot || path.dirname(cur) === cur) break;
    }
  }
  return undefined;
}

function resolveSimpleArtifactPattern(cwd: string, pattern: string): string[] {
  const isAbs = path.isAbsolute(pattern);
  const norm = pattern.replaceAll("\\", "/");
  if (!norm.includes("*")) {
    const full = isAbs ? pattern : path.join(cwd, norm);
    return fs.existsSync(full) ? [norm] : [];
  }
  const dirPart = path.posix.dirname(norm);
  const filePart = path.posix.basename(norm);
  const absDir = isAbs ? dirPart : (dirPart === "." ? cwd : path.join(cwd, dirPart));
  if (!isDir(absDir)) return [];
  const regex = new RegExp(`^${filePart.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);
  return fs.readdirSync(absDir)
    .filter((name) => regex.test(name))
    .sort()
    .map((name) => (dirPart === "." ? name : `${dirPart}/${name}`));
}

function findUniffiPackageScript(cwd: string): string | undefined {
  for (const rel of ["scripts/package-uniffi.sh", "scripts/package-native.sh"]) {
    if (isFile(path.join(cwd, rel))) return rel;
  }
  return undefined;
}

interface OwnerCandidate {
  readonly owner: string;
  readonly cwd: string;
  readonly lang?: string;
}

function collectOwnerCandidates(resolvedRoot: string, config?: ResolvedVibestackConfig): OwnerCandidate[] {
  const candidates: OwnerCandidate[] = [];
  const seenCwd = new Set<string>();
  const add = (owner: string, cwd: string, lang?: string) => {
    const abs = path.resolve(cwd);
    if (seenCwd.has(abs) || !isDir(abs)) return;
    seenCwd.add(abs);
    candidates.push({ owner, cwd: abs, lang });
  };
  if (config) {
    for (const [area, cfg] of Object.entries(config.spec.ownerConfigs).sort(([a], [b]) => a.localeCompare(b))) {
      add(area, cfg.dir ? path.join(resolvedRoot, cfg.dir) : resolvedRoot, cfg.lang);
    }
  }
  add(".", resolvedRoot, config?.rootOwner.lang);
  return candidates;
}

function planNativeShellSteps(
  owner: string,
  cwd: string,
  resolvedRoot: string,
  nativeMode: ReturnType<typeof detectNativeMode>,
): PackageStep[] {
  if (nativeMode === "capacitor") {
    return [{
      target: "capacitor",
      owner,
      label: "pnpm exec cap sync (production)",
      kind: "command",
      command: "pnpm",
      args: ["exec", "cap", "sync"],
      env: { NODE_ENV: "production" },
      cwd,
    }];
  }
  if (nativeMode === "tauri") {
    return [{
      target: "tauri",
      owner,
      label: "cargo tauri build",
      kind: "command",
      command: "cargo",
      args: ["tauri", "build"],
      cwd,
    }];
  }
  if (nativeMode !== "uniffi") return [];
  const crateDir = findUniffiCrateDir(cwd) ?? cwd;
  const featureArgs = cargoHasUniffiFeature(crateDir) ? ["--features", "uniffi"] : [];
  const steps: PackageStep[] = [{
    target: "uniffi",
    owner,
    label: "cargo build --release (uniffi)",
    kind: "command",
    command: "cargo",
    args: ["build", "--release", ...featureArgs],
    cwd: crateDir,
    expectedArtifacts: [cargoArtifactPattern(crateDir, resolvedRoot, "release/lib*")],
  }];
  const pkgScript = findUniffiPackageScript(cwd);
  if (pkgScript) {
    steps.push({
      target: "uniffi",
      owner,
      label: `verify ${pkgScript} (XCFramework/AAR packaging)`,
      kind: "verify-manifest",
      cwd,
      manifestPath: path.join(cwd, pkgScript),
    });
  }
  return steps;
}

export function planPackage(root: string, opts: PlanPackageOptions = {}): PackageStep[] {
  const resolvedRoot = path.resolve(root);
  const hasBin = opts.hasBin ?? ((name: string) => Boolean(onPath(name)));
  let config: ResolvedVibestackConfig | undefined;
  try {
    config = loadConfig(resolvedRoot);
  } catch {
    config = undefined;
  }

  const rawSteps: PackageStep[] = [];
  const bosManifestsAtRoot = findBosAppManifests(resolvedRoot);
  const hasEverythingDev = bosManifestsAtRoot.length > 0;
  const candidates = collectOwnerCandidates(resolvedRoot, config);

  for (const { owner, cwd, lang } of candidates) {
    const nativeMode = detectNativeMode(cwd);
    rawSteps.push(...planNativeShellSteps(owner, cwd, resolvedRoot, nativeMode));

    const bosManifests = cwd === resolvedRoot ? bosManifestsAtRoot : findBosAppManifests(cwd);
    if (bosManifests.length > 0) {
      if (isFile(path.join(resolvedRoot, "package.json"))) {
        rawSteps.push({
          target: "everything-dev",
          owner,
          label: "pnpm run build (everything-dev)",
          kind: "command",
          command: "pnpm",
          args: ["run", "build"],
          cwd: resolvedRoot,
        });
      }
      for (const manifestPath of bosManifests) {
        const rel = path.relative(resolvedRoot, manifestPath).split(path.sep).join("/");
        rawSteps.push({
          target: "everything-dev",
          owner,
          label: `verify ${rel}`,
          kind: "verify-manifest",
          cwd: resolvedRoot,
          manifestPath,
        });
      }
    }

    const anchorRoot = findAnchorRootForOwner(cwd, resolvedRoot, lang);
    const hasAnchor = Boolean(anchorRoot);
    const hasFoundry = isFile(path.join(cwd, "foundry.toml"));
    const hasCargo = isFile(path.join(cwd, "Cargo.toml"));
    const hasPyproject = isFile(path.join(cwd, "pyproject.toml"));
    const hasSwiftPkg = isFile(path.join(cwd, "Package.swift"));
    const hasGradle = isFile(path.join(cwd, "build.gradle.kts"))
      || isFile(path.join(cwd, "build.gradle"))
      || isFile(path.join(cwd, "settings.gradle.kts"))
      || isFile(path.join(cwd, "settings.gradle"));
    const hasPackageJson = isFile(path.join(cwd, "package.json"));

    if (hasAnchor && anchorRoot) {
      if (hasBin("anchor")) {
        rawSteps.push({
          target: "solana",
          owner,
          label: "anchor build",
          kind: "command",
          command: "anchor",
          args: ["build"],
          cwd: anchorRoot,
          expectedArtifacts: [
            cargoArtifactPattern(anchorRoot, resolvedRoot, "deploy/*.so"),
            cargoArtifactPattern(anchorRoot, resolvedRoot, "idl/*.json"),
          ],
        });
      } else if (hasBin("cargo-build-sbf")) {
        rawSteps.push({
          target: "solana",
          owner,
          label: "cargo build-sbf",
          kind: "command",
          command: "cargo",
          args: ["build-sbf"],
          cwd,
          expectedArtifacts: [cargoArtifactPattern(cwd, resolvedRoot, "deploy/*.so")],
        });
      } else {
        rawSteps.push({
          target: "solana",
          owner,
          label: "cargo build --release",
          kind: "command",
          command: "cargo",
          args: ["build", "--release"],
          cwd,
          expectedArtifacts: [cargoArtifactPattern(cwd, resolvedRoot, "release")],
        });
      }
    } else if (hasCargo && nativeMode !== "tauri" && nativeMode !== "uniffi") {
      const isWs = cargoIsWorkspace(cwd);
      const hasLock = isFile(path.join(cwd, "Cargo.lock"));
      rawSteps.push({
        target: "rust",
        owner,
        label: "cargo build --release",
        kind: "command",
        command: "cargo",
        args: ["build", "--release", ...(isWs ? ["--workspace"] : []), ...(hasLock ? ["--locked"] : [])],
        cwd,
        expectedArtifacts: [cargoArtifactPattern(cwd, resolvedRoot, "release")],
      });
    }

    if (hasSwiftPkg) {
      rawSteps.push({
        target: "swift",
        owner,
        label: "swift build -c release",
        kind: "command",
        command: "swift",
        args: ["build", "-c", "release"],
        cwd,
        expectedArtifacts: [".build/release"],
      });
    }

    if (hasGradle) {
      const wrapperName = process.platform === "win32" ? "gradlew.bat" : "gradlew";
      const hasWrapper = isFile(path.join(cwd, wrapperName));
      rawSteps.push({
        target: "kotlin",
        owner,
        label: hasWrapper ? `./${wrapperName} assemble` : "gradle assemble",
        kind: "command",
        command: hasWrapper ? `./${wrapperName}` : "gradle",
        args: ["assemble"],
        cwd,
      });
    }

    if (hasPyproject) {
      const useUv = hasBin("uv");
      rawSteps.push({
        target: "python",
        owner,
        label: useUv ? "uv build" : "python3 -m build",
        kind: "command",
        command: useUv ? "uv" : "python3",
        args: useUv ? ["build"] : ["-m", "build"],
        cwd,
        expectedArtifacts: ["dist/*.whl", "dist/*.tar.gz"],
      });
    }

    if (hasFoundry) {
      rawSteps.push({
        target: "solidity",
        owner,
        label: "forge build --sizes",
        kind: "command",
        command: "forge",
        args: ["build", "--sizes"],
        cwd,
        expectedArtifacts: ["out"],
      });
      for (const relScript of findSolidityDeployScripts(cwd)) {
        rawSteps.push({
          target: "solidity",
          owner,
          label: `forge script dry-run (${relScript})`,
          kind: "command",
          command: "forge",
          args: ["script", relScript, "--offline"],
          cwd,
        });
      }
    }

    if (!hasEverythingDev && !hasAnchor && !hasFoundry && !hasCargo && !hasPyproject && !hasSwiftPkg && !hasGradle && nativeMode === "web") {
      const studioBuild = cwd === resolvedRoot ? config?.studio.build : undefined;
      const scripts = hasPackageJson ? packageScripts(cwd) : {};
      const jsTarget = lang === "vibelang" ? "vibelang" : "ts";
      const hasAlchemy = isFile(path.join(cwd, "alchemy.run.ts"));
      const alchemyNote = hasAlchemy ? " (deploy: pnpm exec alchemy deploy)" : "";
      if (studioBuild) {
        const parsed = parseCommandString(studioBuild);
        if (parsed) {
          rawSteps.push({
            target: jsTarget,
            owner,
            label: `${studioBuild}${alchemyNote}`,
            kind: "command",
            command: parsed.command,
            args: parsed.args,
            ...(Object.keys(parsed.env).length ? { env: parsed.env } : {}),
            cwd,
          });
        }
      } else if (scripts.build) {
        rawSteps.push({
          target: jsTarget,
          owner,
          label: `pnpm run build${alchemyNote}`,
          kind: "command",
          command: "pnpm",
          args: ["run", "build"],
          cwd,
        });
      }
    }

    const dockerfilePath = path.join(cwd, "Dockerfile");
    if (isFile(dockerfilePath)) {
      const rel = path.relative(resolvedRoot, dockerfilePath).split(path.sep).join("/") || "Dockerfile";
      rawSteps.push({
        target: "docker",
        owner,
        label: `verify ${rel}`,
        kind: "verify-manifest",
        cwd,
        manifestPath: dockerfilePath,
      });
    }
  }

  const deduped: PackageStep[] = [];
  const seenKey = new Set<string>();
  for (const step of rawSteps) {
    if (opts.owner && step.owner !== opts.owner) continue;
    if (opts.target && step.target !== opts.target) continue;
    const key = JSON.stringify([step.kind, step.command ?? "", step.args ?? [], step.cwd, step.manifestPath ?? ""]);
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    deduped.push(step);
  }
  return deduped;
}

async function verifyManifestStep(step: PackageStep): Promise<{ ok: boolean; output: string; artifacts: string[] }> {
  const file = step.manifestPath;
  if (!file || !isFile(file)) {
    return { ok: false, output: `manifest not found: ${file ?? "(missing)"}`, artifacts: [] };
  }
  const rel = path.relative(step.cwd, file).split(path.sep).join("/") || path.basename(file);
  if (path.basename(file) === "Dockerfile") {
    const text = fs.readFileSync(file, "utf8");
    if (!/^\s*FROM\s+\S+/m.test(text)) {
      return { ok: false, output: `${rel}: missing FROM instruction`, artifacts: [] };
    }
    return { ok: true, output: `Dockerfile valid (${rel})`, artifacts: [rel] };
  }
  if (file.endsWith(".sh")) {
    const text = fs.readFileSync(file, "utf8");
    if (!text.trim()) return { ok: false, output: `${rel}: empty packaging script`, artifacts: [] };
    return { ok: true, output: `packaging script present (${rel})`, artifacts: [rel] };
  }
  try {
    const mod = await import(`${pathToFileURL(file).href}?t=${String(Date.now())}`) as {
      bosApp?: { id?: unknown; contract?: unknown; mounts?: unknown; mountRoute?: unknown };
      default?: { id?: unknown; contract?: unknown; mounts?: unknown; mountRoute?: unknown };
    };
    const app = mod.bosApp ?? mod.default;
    if (!app || typeof app !== "object") {
      return { ok: false, output: `${rel}: expected exported bosApp object`, artifacts: [] };
    }
    if (typeof app.id !== "string" || !bosAppTextWritten(app.id)) {
      return { ok: false, output: `${rel}: bosApp.id must be a non-empty string`, artifacts: [] };
    }
    if (!app.contract || typeof app.contract !== "object") {
      return { ok: false, output: `${rel}: bosApp.contract must be an object`, artifacts: [] };
    }
    const hasMounts = (Array.isArray(app.mounts) && app.mounts.length > 0)
      || (typeof app.mountRoute === "string" && bosAppTextWritten(app.mountRoute));
    if (!hasMounts) {
      return { ok: false, output: `${rel}: bosApp must declare non-empty mounts or mountRoute`, artifacts: [] };
    }
    return { ok: true, output: `bosApp "${app.id}" verified`, artifacts: [rel] };
  } catch (error: unknown) {
    return { ok: false, output: `${rel}: ${error instanceof Error ? error.message : String(error)}`, artifacts: [] };
  }
}

export async function runPackage(root: string, opts: RunPackageOptions = {}): Promise<PackageReport> {
  const resolvedRoot = path.resolve(root);
  const dryRun = Boolean(opts.dryRun);
  const plan = planPackage(resolvedRoot, opts);

  if (dryRun) {
    return {
      ok: true,
      root: resolvedRoot,
      dryRun: true,
      steps: plan.map((step) => ({
        step,
        ok: true,
        skipped: true,
        exitCode: 0,
        durationMs: 0,
        artifacts: step.expectedArtifacts ? [...step.expectedArtifacts] : [],
      })),
    };
  }

  const results: PackageStepResult[] = [];
  for (const step of plan) {
    const started = performance.now();
    if (step.kind === "verify-manifest") {
      const verified = await verifyManifestStep(step);
      const durationMs = Math.round(performance.now() - started);
      results.push({
        step,
        ok: verified.ok,
        exitCode: verified.ok ? 0 : 1,
        durationMs,
        artifacts: verified.artifacts,
        output: verified.output,
      });
      if (!verified.ok) break;
      continue;
    }

    let ok: boolean;
    let exitCode: number;
    let output: string;
    if (opts.runCommand) {
      const res = await opts.runCommand(step);
      ok = res.ok;
      exitCode = res.exitCode;
      output = res.output;
    } else {
      const env = step.env ? { ...process.env, ...step.env } : process.env;
      const res = await exec(step.command!, [...(step.args ?? [])], step.cwd, env);
      ok = res.status === 0 && !res.stopped;
      exitCode = res.status ?? 1;
      output = `${res.stdout}\n${res.stderr}`.trim();
      if (res.stopped) output = `${res.stopped}\n${output}`.trim();
    }

    const artifacts = ok && step.expectedArtifacts?.length
      ? [...new Set(step.expectedArtifacts.flatMap((pat) => resolveSimpleArtifactPattern(step.cwd, pat)))]
      : [];
    const missingExpected = ok && Boolean(step.expectedArtifacts?.length) && artifacts.length === 0;
    const stepOk = ok && !missingExpected;
    const durationMs = Math.round(performance.now() - started);
    results.push({
      step,
      ok: stepOk,
      exitCode: stepOk ? 0 : (exitCode || 1),
      durationMs,
      artifacts,
      output: missingExpected
        ? `${output ? `${output}\n` : ""}expected build artifacts not found: ${step.expectedArtifacts!.join(", ")}`
        : output,
    });
    if (!stepOk) break;
  }

  return {
    ok: results.every((r) => r.ok),
    root: resolvedRoot,
    dryRun: false,
    steps: results,
  };
}

export async function runPackageCommand(argv: readonly string[], cwd = process.cwd()): Promise<number> {
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log(PACKAGE_USAGE);
    return 0;
  }
  let json = false;
  let dryRun = false;
  let owner: string | undefined;
  let target: string | undefined;
  let dir: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--json") { json = true; continue; }
    if (arg === "--dry-run") { dryRun = true; continue; }
    if (arg === "--owner" || arg.startsWith("--owner=")) {
      owner = arg === "--owner" ? argv[++i] : arg.slice("--owner=".length);
      if (!owner || owner.startsWith("-")) {
        console.error("package: --owner requires a value");
        return 2;
      }
      continue;
    }
    if (arg === "--target" || arg.startsWith("--target=")) {
      target = arg === "--target" ? argv[++i] : arg.slice("--target=".length);
      if (!target || target.startsWith("-")) {
        console.error("package: --target requires a value");
        return 2;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      console.error(`package: unknown option ${arg}`);
      return 2;
    }
    if (dir !== undefined) {
      console.error(`package: unexpected argument ${arg}`);
      return 2;
    }
    dir = arg;
  }

  const targetRoot = path.resolve(cwd, dir ?? ".");
  if (!isDir(targetRoot)) {
    const msg = `package: not an existing directory: ${targetRoot}`;
    if (json) console.log(JSON.stringify({ ok: false, root: targetRoot, dryRun, steps: [], error: msg }, null, 2));
    else console.error(msg);
    return 2;
  }

  const report = await runPackage(targetRoot, { owner, target, dryRun });
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.steps.length === 0) {
    console.log("no packaging steps detected for this project");
  } else {
    for (const item of report.steps) {
      const icon = item.skipped ? "-" : item.ok ? "✓" : "✗";
      const time = item.skipped ? "dry-run" : `${String(item.durationMs)}ms`;
      const artifacts = item.artifacts.length ? ` [${item.artifacts.join(", ")}]` : "";
      console.log(`${icon} ${item.step.target.padEnd(14)} ${item.step.label} (${time})${artifacts}`);
      if (!item.ok && item.output) console.error(item.output);
    }
  }
  return report.ok ? 0 : 1;
}
