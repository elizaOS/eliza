import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { entry, recall, store } from "../cache.ts";
import { cacheDirectory } from "../config.ts";
import { emitRustOwner } from "../gen/rust.ts";
import { policyLintStageFailure } from "../lint-polyglot.ts";
import { writeWhole } from "../run.ts";
import type { TestProfile } from "../testing/profile.ts";
import { digest } from "../util.ts";
import {
  collectOwnerFiles,
  computeOwnerFastStamps,
  computeOwnerFingerprint,
  findBinaryIn,
  finishVerifyOutcome,
  probeToolVersion,
  runCargoCommand,
  runVerifyTool,
} from "./shared.ts";
import type {
  ReplayRequest,
  StageOutcome,
  TargetBackend,
  TargetFingerprint,
  TestRequest,
  TypecheckRequest,
  VerifyRequest,
} from "./types.ts";

const RUST_EXTENSIONS = [".rs"] as const;
const RUST_MANIFESTS = ["Cargo.toml"] as const;
const RUST_LOCKFILES = ["Cargo.lock"] as const;
const RUST_IGNORE_DIRS = ["target"] as const;

const SKIP_DIRS = new Set(["target", ".git", "node_modules", ".spec-cache", ".turbo"]);

const STRICT_CLIPPY_FLAGS = [
  "-D", "warnings",
  "-D", "clippy::unwrap_used",
  "-D", "clippy::expect_used",
  "-D", "clippy::panic",
  "-D", "clippy::todo",
  "-D", "clippy::unimplemented",
  "-D", "clippy::dbg_macro",
] as const;

const isRustFile = (name: string): boolean => name.endsWith(".rs") || name === "Cargo.toml" || name === "Cargo.lock";

function cargoExtraDirs(): string[] {
  return [path.join(os.homedir(), ".cargo", "bin")];
}

function findRustBin(name: string): string | undefined {
  return findBinaryIn(name, cargoExtraDirs());
}

function isWorkspaceManifest(manifestPath: string): boolean {
  try {
    return /^\s*\[workspace\]/m.test(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return false;
  }
}

function collectRustFiles(dir: string): string[] {
  return collectOwnerFiles(dir, SKIP_DIRS, isRustFile);
}

function rustFastStamps(root: string, ownerDir: string, clock?: { maxCtimeMs: number }): readonly [string, string][] {
  return computeOwnerFastStamps(root, collectRustFiles(ownerDir), clock);
}

function rustInputFingerprint(ownerDir: string, kind: "types" | "tests" | "driver", mode: TestProfile): string | undefined {
  return computeOwnerFingerprint(ownerDir, collectRustFiles(ownerDir), "rust-v2", kind, mode);
}

function wireJsonLine(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

function runCargo(
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
  cancellation?: AbortSignal,
): Promise<{ ok: boolean; output: string }> {
  return runCargoCommand(args, cwd, env, cancellation);
}

function toolVersion(cmd: string, args: string[], cwd: string): Promise<string | undefined> {
  return probeToolVersion(findRustBin(cmd), args, cwd);
}

async function fingerprintRust(ownerDir: string): Promise<TargetFingerprint> {
  const cwd = fs.existsSync(ownerDir) ? ownerDir : process.cwd();
  const [rustcVer, cargoVer, clippyVer, nextestVer, kaniVer, verusVer] = await Promise.all([
    toolVersion("rustc", ["--version"], cwd),
    toolVersion("cargo", ["--version"], cwd),
    toolVersion("cargo", ["clippy", "--version"], cwd),
    findRustBin("cargo-nextest") ? toolVersion("cargo", ["nextest", "--version"], cwd) : Promise.resolve(undefined),
    findRustBin("cargo-kani") ? toolVersion("cargo", ["kani", "--version"], cwd) : Promise.resolve(undefined),
    findRustBin("verus") ? toolVersion("verus", ["--version"], cwd) : Promise.resolve(undefined),
  ]);
  const extra: Record<string, string> = {};
  if (cargoVer) extra.cargo = cargoVer;
  if (clippyVer) extra.clippy = clippyVer;
  if (nextestVer) extra.nextest = nextestVer;
  if (kaniVer) extra.kani = kaniVer;
  if (verusVer) extra.verus = verusVer;
  return {
    id: "rust",
    version: rustcVer ?? "unknown",
    extra,
  };
}

async function replayRustOwner(req: ReplayRequest): Promise<StageOutcome> {
  const manifest = path.join(req.ownerDir, "gen", "Cargo.toml");
  if (!fs.existsSync(manifest)) {
    return { ok: false, summary: `no generated Rust crate found at ${manifest}` };
  }
  const lines = req.traces.map((trace) => wireJsonLine({ module: req.spec.name, trace }));
  const traceContent = `${lines.join("\n")}\n`;
  const traceHash = digest(traceContent);
  const fp = await fingerprintRust(req.ownerDir);
  const genInputs = computeOwnerFingerprint(
    path.join(req.ownerDir, "gen"),
    collectOwnerFiles(path.join(req.ownerDir, "gen"), SKIP_DIRS, (name) => name.endsWith(".rs") || name === "Cargo.toml"),
    "rust-replay-v1",
    "tests",
    "normal",
  );
  const relOwner = path.relative(req.root, req.ownerDir).replaceAll(path.sep, "/");
  const kept = genInputs
    ? await entry(req.root, "action", `rust-replay:${relOwner}:${req.spec.name}`, {
      format: "rust-replay-v1",
      fp: JSON.stringify(fp),
      inputs: genInputs,
      traceHash,
      wireRoundtrip: String(Boolean(req.wireRoundtrip)),
    }, false)
    : undefined;
  const okSummary = `generated Rust agrees with Quint on ${req.traces.length} traces${req.wireRoundtrip ? " (with JSON wire roundtrip)" : ""}`;
  if (kept && recall<boolean>(req.memory, kept)) {
    return { ok: true, summary: `${okSummary} (cached)`, cacheable: true };
  }

  const tracePath = path.join(cacheDirectory(req.root), `replay-rust-${req.spec.name}.jsonl`);
  writeWhole(tracePath, traceContent);

  const env: NodeJS.ProcessEnv = {
    VIBESTACK_REPLAY_TRACES: tracePath,
    ...(req.wireRoundtrip ? { VIBESTACK_WIRE_ROUNDTRIP: "1" } : {}),
  };
  const r = await runCargo(
    ["test", "--manifest-path", manifest, "--test", "replay", "--", "--nocapture"],
    req.ownerDir,
    env,
    req.memory.actionSignal,
  );
  if (!r.ok) {
    return {
      ok: false,
      summary: `generated Rust core disagreed with Quint on ${req.spec.name}`,
      detail: r.output,
      cacheable: false,
    };
  }
  if (kept) store(req.memory, kept, true);
  return {
    ok: true,
    summary: okSummary,
    cacheable: true,
  };
}

function resolveRustManifests(ownerDir: string) {
  const ownerManifest = path.join(ownerDir, "Cargo.toml");
  const genManifest = path.join(ownerDir, "gen", "Cargo.toml");
  return {
    ownerManifest,
    genManifest,
    hasOwner: fs.existsSync(ownerManifest),
    hasGen: fs.existsSync(genManifest),
  };
}

async function typecheckRustOwner(req: TypecheckRequest): Promise<StageOutcome | undefined> {
  const { ownerManifest, genManifest, hasOwner, hasGen } = resolveRustManifests(req.ownerDir);
  if (!hasOwner && !hasGen) return undefined;

  const fp = await fingerprintRust(req.ownerDir);
  const inputs = rustInputFingerprint(req.ownerDir, "types", "normal");
  const kept = inputs
    ? await entry(req.root, "types", req.dirPrefix, { format: "rust-types-v2", fp: JSON.stringify(fp), inputs })
    : undefined;
  if (kept && recall<boolean>(req.memory, kept)) {
    return {
      ok: true,
      summary: "Rust crate passes policy lint and cargo clippy",
      detail: "",
      cacheable: true,
    };
  }

  const policyFailure = await policyLintStageFailure(req.ownerDir, "rust");
  if (policyFailure) return policyFailure;

  const targetFlags = hasOwner
    ? (isWorkspaceManifest(ownerManifest) ? ["--workspace"] : ["--manifest-path", ownerManifest])
    : ["--manifest-path", genManifest];

  const strictClippy = await runCargo(
    ["clippy", ...targetFlags, "--lib", "--bins", "--", ...STRICT_CLIPPY_FLAGS],
    req.ownerDir,
    undefined,
    req.memory.actionSignal,
  );
  if (!strictClippy.ok) {
    return {
      ok: false,
      summary: "Rust crate failed strict cargo clippy (--lib --bins)",
      detail: strictClippy.output,
      cacheable: false,
    };
  }

  const testsClippy = await runCargo(
    ["clippy", ...targetFlags, "--tests", "--", "-D", "warnings"],
    req.ownerDir,
    undefined,
    req.memory.actionSignal,
  );
  if (!testsClippy.ok) {
    return {
      ok: false,
      summary: "Rust tests failed cargo clippy (--tests)",
      detail: testsClippy.output,
      cacheable: false,
    };
  }

  if (kept) store(req.memory, kept, true);
  return {
    ok: true,
    summary: "Rust crate passes policy lint and cargo clippy",
    detail: "",
    cacheable: true,
  };
}

function rustTestSubcommand(): string[] {
  return findRustBin("cargo-nextest") ? ["nextest", "run"] : ["test"];
}

async function testRustOwner(req: TestRequest): Promise<StageOutcome | undefined> {
  const { ownerManifest, genManifest, hasOwner, hasGen } = resolveRustManifests(req.ownerDir);
  const wantsProptest = req.owner.faces.proptest !== false;
  const hasGenProps = hasGen && wantsProptest && fs.existsSync(path.join(req.ownerDir, "gen", "tests", "properties.rs"));
  if (!hasOwner && !hasGenProps) return undefined;

  const fp = await fingerprintRust(req.ownerDir);
  const inputs = rustInputFingerprint(req.ownerDir, "tests", req.mode);
  const kept = !req.fresh && inputs
    ? await entry(req.root, "tests", req.dirPrefix, {
      format: "rust-tests-v2",
      fp: JSON.stringify(fp),
      inputs,
      mode: req.mode,
      proptest: String(wantsProptest),
    })
    : undefined;
  if (kept && recall<boolean>(req.memory, kept)) {
    return { ok: true, summary: "Rust tests pass (cached)", detail: "", cacheable: true };
  }

  const subcmd = rustTestSubcommand();
  const isWorkspace = hasOwner && isWorkspaceManifest(ownerManifest);

  if (hasOwner) {
    const args = isWorkspace ? [...subcmd, "--workspace"] : [...subcmd, "--manifest-path", ownerManifest];
    const r = await runCargo(args, req.ownerDir, undefined, req.memory.actionSignal);
    if (!r.ok) {
      return { ok: false, summary: "Rust tests failed", detail: r.output, cacheable: false };
    }
  }

  if (hasGenProps && !isWorkspace) {
    const propRes = await runCargo(
      [...subcmd, "--manifest-path", genManifest, "--test", "properties"],
      req.ownerDir,
      undefined,
      req.memory.actionSignal,
    );
    if (!propRes.ok) {
      return { ok: false, summary: "Rust generated property tests failed", detail: propRes.output, cacheable: false };
    }
  }

  if (kept) store(req.memory, kept, true);
  return {
    ok: true,
    summary: `Rust tests pass${subcmd[0] === "nextest" ? " (nextest)" : ""}`,
    detail: "",
    cacheable: true,
  };
}

async function verifyRustOwner(req: VerifyRequest): Promise<StageOutcome | undefined> {
  const mode = req.owner.stages.verify;
  if (mode !== "kani" && mode !== "verus") return undefined;

  const fp = await fingerprintRust(req.ownerDir);
  const inputs = rustInputFingerprint(req.ownerDir, "types", "normal");
  const kept = inputs
    ? await entry(req.root, "action", `rust-verify:${req.dirPrefix}`, {
      format: `rust-verify-${mode}-v1`,
      fp: JSON.stringify(fp),
      inputs,
    }, false)
    : undefined;

  if (mode === "kani") {
    if (!findRustBin("cargo-kani")) {
      return {
        ok: false,
        summary: "cargo-kani is not installed",
        detail: "Install Kani with `cargo install --locked kani-verifier && cargo kani setup`, or set `stages.verify` to `\"none\"`.",
        cacheable: false,
      };
    }
    if (kept && recall<boolean>(req.memory, kept)) {
      return { ok: true, summary: "Kani proofs verified (cached)", detail: "", cacheable: true };
    }
    const ownerManifest = path.join(req.ownerDir, "Cargo.toml");
    const args = fs.existsSync(ownerManifest) && isWorkspaceManifest(ownerManifest) ? ["kani", "--workspace"] : ["kani"];
    const r = await runCargo(args, req.ownerDir, undefined, req.memory.actionSignal);
    return finishVerifyOutcome(r.ok, r.output, "Kani proofs verified", "Kani verification failed", () => {
      if (kept) store(req.memory, kept, true);
    });
  }

  const verusExe = findRustBin("verus");
  if (!verusExe) {
    return {
      ok: false,
      summary: "verus is not installed",
      detail: "Install Verus and ensure `verus` is on PATH, or set `stages.verify` to `\"none\"`.",
      cacheable: false,
    };
  }
  const libRs = path.join(req.ownerDir, "src", "lib.rs");
  const targetFile = fs.existsSync(libRs) ? libRs : path.join(req.ownerDir, "src", "main.rs");
  if (!fs.existsSync(targetFile)) {
    return { ok: false, summary: "no src/lib.rs or src/main.rs found for Verus verification", cacheable: false };
  }
  if (kept && recall<boolean>(req.memory, kept)) {
    return { ok: true, summary: "Verus proofs verified (cached)", detail: "", cacheable: true };
  }
  return runVerifyTool(verusExe, [targetFile], req.ownerDir, "Verus proofs verified", "Verus verification failed", req.memory.actionSignal, () => {
    if (kept) store(req.memory, kept, true);
  });
}

export const rustTarget: TargetBackend = {
  id: "rust",
  label: "Rust",
  mode: "native-core",
  extensions: RUST_EXTENSIONS,
  manifestFiles: RUST_MANIFESTS,
  lockFiles: RUST_LOCKFILES,
  ignoreDirs: RUST_IGNORE_DIRS,
  emitOwner: emitRustOwner,
  replay: replayRustOwner,
  typecheck: typecheckRustOwner,
  runTests: testRustOwner,
  verify: verifyRustOwner,
  fingerprint: fingerprintRust,
  fastStamps: rustFastStamps,
  inputFingerprint: rustInputFingerprint,
  isTestFile(relPosixPath: string): boolean {
    return /(?:^|\/)tests\/.*\.rs$/.test(relPosixPath) || /_test\.rs$/.test(relPosixPath);
  },
};
