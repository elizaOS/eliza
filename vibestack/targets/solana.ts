import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { entry, recall, store } from "../cache.ts";
import { cacheDirectory } from "../config.ts";
import { emitSolanaOwner, type SolanaSpecMeta } from "../gen/solana.ts";
import { policyLintStageFailure } from "../lint-polyglot.ts";
import { exec, writeWhole } from "../run.ts";
import type { TestProfile } from "../testing/profile.ts";
import { digest, fileDigestIfExists, readRawCargoPackageName } from "../util.ts";
import {
  ensureClippyConfDir,
  isWorkspaceManifest,
  resolveUserCargoFmtArgs,
  runKaniOrVerusVerify,
  runStrictCargoClippy,
  workspaceHasDoctests,
} from "./rust.ts";
import {
  collectOwnerFiles,
  computeOwnerFastStamps,
  computeOwnerFingerprint,
  findBinaryIn,
  isFormatSkipped,
  probeToolVersion,
  resolveCargoWorkspaceRoot,
  runCargoCommand,
  runGroupedReplayBatch,
  runVerifyTool,
} from "./shared.ts";
import {
  BYTES_ALIASES,
  checkCodamaArrayNode,
  checkCodamaSdkHash,
  checkScalarCodamaParity,
  computeIdlHash,
  indexDefinedTypes,
  normalizeName,
  normalizeToCodama,
  PUBKEY_ALIASES,
  readRecordedSdkHash,
  resolveAccountFieldsOrReport,
  SOLANA_INT_FORMATS,
  unwrapCodamaType,
  validateCodamaParity,
  type CodamaParityIssue,
  type CodamaTypeNode,
} from "./solana-idl.ts";
import type {
  ReplayRequest,
  StageOutcome,
  TargetBackend,
  TargetFingerprint,
  TestRequest,
  TypecheckRequest,
  VerifyRequest,
} from "./types.ts";

export { emitSolanaOwner };

const SOLANA_EXTENSIONS = [".rs"] as const;
const SOLANA_MANIFESTS = ["Anchor.toml", "Cargo.toml", "codama.json"] as const;
const SOLANA_LOCKFILES = ["Cargo.lock"] as const;
const SOLANA_IGNORE_DIRS = ["target", ".anchor", "test-ledger"] as const;
const SKIP_DIRS = new Set(["target", ".anchor", "test-ledger", ".git", "node_modules", ".spec-cache", ".turbo"]);

function cargoExtraDirs(): string[] {
  return [
    path.join(os.homedir(), ".cargo", "bin"),
    path.join(os.homedir(), ".local", "share", "solana", "install", "active_release", "bin"),
  ];
}

function findBinary(name: string): string | undefined {
  return findBinaryIn(name, cargoExtraDirs());
}

const isSolanaFile = (name: string): boolean =>
  name.endsWith(".rs")
  || name === "Anchor.toml"
  || name === "Cargo.toml"
  || name === "Cargo.lock"
  || name === "codama.json"
  || name.endsWith("_spec_meta.json");

function collectSolanaFiles(dir: string): string[] {
  return collectOwnerFiles(dir, SKIP_DIRS, isSolanaFile);
}

function discoverIdlFiles(ownerDir: string): string[] {
  const found: string[] = [];
  const codamaCfg = path.join(ownerDir, "codama.json");
  if (fs.existsSync(codamaCfg)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(codamaCfg, "utf8")) as Record<string, unknown>;
      if (typeof parsed.idl === "string") {
        const resolved = path.resolve(ownerDir, parsed.idl);
        if (fs.existsSync(resolved)) found.push(resolved);
      }
    } catch {
      // ignore invalid codama.json here; validated below
    }
  }
  const targetIdlDir = path.join(ownerDir, "target", "idl");
  if (fs.existsSync(targetIdlDir)) {
    for (const item of fs.readdirSync(targetIdlDir).sort()) {
      if (item.endsWith(".json")) found.push(path.join(targetIdlDir, item));
    }
  }
  const rootIdl = path.join(ownerDir, "idl.json");
  if (fs.existsSync(rootIdl)) found.push(rootIdl);
  return [...new Set(found)];
}

export function sdkDirText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const dir = value.trim();
  return dir.replace(/[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufe00-\ufe0f\u{e0100}-\u{e01ef}\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0\ufff0-\ufff8\u0000-\u001f\u007f-\u009f]/gu, "").trim().length > 0 ? dir : undefined;
}

function discoverCodamaSdkDirs(ownerDir: string): string[] {
  const codamaCfg = path.join(ownerDir, "codama.json");
  if (!fs.existsSync(codamaCfg)) return [];
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(codamaCfg, "utf8")) as Record<string, unknown>;
  } catch {
    return [];
  }
  const found: string[] = [];
  const sdkDir = sdkDirText(parsed.sdkDir);
  if (sdkDir !== undefined) {
    found.push(path.resolve(ownerDir, sdkDir));
  } else if (typeof parsed.sdkDir === "string" && parsed.sdkDir.trim() !== "") {
    throw new Error(`invalid sdkDir in codama.json: ${JSON.stringify(parsed.sdkDir)} renders as nothing`);
  }
  const scripts = parsed.scripts;
  if (scripts && typeof scripts === "object" && !Array.isArray(scripts)) {
    for (const entryCfg of Object.values(scripts as Record<string, unknown>)) {
      if (!entryCfg || typeof entryCfg !== "object" || Array.isArray(entryCfg)) continue;
      const args = (entryCfg as { args?: unknown }).args;
      if (!Array.isArray(args)) continue;
      for (const arg of args) {
        if (typeof arg !== "string" || !arg.trim()) continue;
        const resolved = path.resolve(ownerDir, arg.trim());
        if (fs.existsSync(resolved) && readRecordedSdkHash(resolved) !== undefined) {
          found.push(resolved);
        }
      }
    }
  }
  return [...new Set(found)];
}

function collectCodamaSdkMarkerFiles(ownerDir: string): string[] {
  const files: string[] = [];
  for (const sdkDir of discoverCodamaSdkDirs(ownerDir)) {
    for (const name of [".vibestack-idl-hash", "codama.hash", ".idl-hash", "index.ts", "index.js"]) {
      const candidate = path.join(sdkDir, name);
      if (fs.existsSync(candidate)) files.push(candidate);
    }
  }
  return files;
}
interface MetaParityTarget {
  readonly subject: string;
  readonly unboundedCode: "arg-unbounded-int" | "account-unbounded-int";
  readonly mismatchCode: "arg-type-mismatch" | "account-field-type-mismatch";
}

function checkMetaKindParity(
  kind: string,
  codamaNode: CodamaTypeNode,
  definedTypes: ReadonlyMap<string, CodamaTypeNode>,
  target: MetaParityTarget,
  issues: CodamaParityIssue[],
): void {
  const { subject, unboundedCode, mismatchCode } = target;
  const actual = unwrapCodamaType(codamaNode, definedTypes);
  const intFmt = SOLANA_INT_FORMATS[kind];
  if (intFmt) return checkScalarCodamaParity({ kind: "int", format: intFmt }, actual, subject, unboundedCode, mismatchCode, issues);
  if (PUBKEY_ALIASES.has(kind)) return checkScalarCodamaParity({ kind: "pubkey" }, actual, subject, unboundedCode, mismatchCode, issues);
  if (BYTES_ALIASES.has(kind)) return checkScalarCodamaParity({ kind: "bytes" }, actual, subject, unboundedCode, mismatchCode, issues);
  if (kind === "int" || kind === "SafeInt" || kind === "BigInt") {
    return checkScalarCodamaParity({ kind: "unbounded-int", label: kind }, actual, subject, unboundedCode, mismatchCode, issues);
  }
  if (kind === "bool") return checkScalarCodamaParity({ kind: "bool" }, actual, subject, unboundedCode, mismatchCode, issues);
  if (kind === "str") return checkScalarCodamaParity({ kind: "str" }, actual, subject, unboundedCode, mismatchCode, issues);
  const listMatch = /^(?:List|Set)\[(.+)\]$/.exec(kind);
  if (listMatch) {
    const item = checkCodamaArrayNode(actual, subject, mismatchCode, issues);
    if (item) checkMetaKindParity(listMatch[1], item, definedTypes, { ...target, subject: `${subject}[]` }, issues);
  }
}

function checkSpecMetaAgainstIdl(
  meta: SolanaSpecMeta,
  idl: unknown,
  unmodeledInstructions: readonly string[] = [],
): CodamaParityIssue[] {
  const issues: CodamaParityIssue[] = [];
  let root;
  try {
    root = normalizeToCodama(idl);
  } catch (error) {
    return [{
      code: "invalid-idl",
      severity: "error",
      subject: meta.module,
      message: error instanceof Error ? error.message : String(error),
    }];
  }
  const program = root.program;
  const definedTypes = indexDefinedTypes(program);
  const unmodeled = new Set(unmodeledInstructions.map((n) => normalizeName(n)));
  const ixByNorm = new Map(program.instructions.map((ix) => [normalizeName(ix.name), ix]));
  const matchedIxs = new Set<string>();

  for (const ixMeta of meta.instructions) {
    const ix = ixByNorm.get(ixMeta.normalizedName);
    if (!ix) {
      issues.push({
        code: "instruction-missing",
        severity: "error",
        subject: ixMeta.name,
        message: `Quint transition "${ixMeta.name}" has no matching Codama instructionNode`,
      });
      continue;
    }
    matchedIxs.add(ixMeta.normalizedName);
    if (ixMeta.hasSigner) {
      const hasRequiredSigner = ix.accounts.some((a) => a.isSigner === true);
      if (!hasRequiredSigner) {
        const hasEither = ix.accounts.some((a) => a.isSigner === "either");
        issues.push({
          code: hasEither ? "signer-ambiguous" : "signer-missing",
          severity: "error",
          subject: ixMeta.name,
          message: hasEither
            ? `P0 signer violation: transition "${ixMeta.name}" requires a mandatory signer, but Codama instruction "${ix.name}" only has isSigner: "either"`
            : `P0 signer violation: transition "${ixMeta.name}" takes \`by\`, so Codama instruction "${ix.name}" MUST declare an account with isSigner: true`,
        });
      }
    }

    const accountNames = new Set(ix.accounts.map((a) => normalizeName(a.name)));
    const argsByNorm = new Map(ix.arguments.map((a) => [normalizeName(a.name), a]));
    const matchedArgs = new Set<string>();
    for (const param of ixMeta.params) {
      const pNorm = normalizeName(param.name);
      const idlArg = argsByNorm.get(pNorm);
      if (idlArg) {
        matchedArgs.add(pNorm);
        checkMetaKindParity(
          param.kind,
          idlArg.type,
          definedTypes,
          { subject: `${ixMeta.name}.${param.name}`, unboundedCode: "arg-unbounded-int", mismatchCode: "arg-type-mismatch" },
          issues,
        );
      } else if (PUBKEY_ALIASES.has(param.kind) && accountNames.has(pNorm)) {
        continue;
      } else if (param.kind === "int" || param.kind === "SafeInt" || param.kind === "BigInt") {
        issues.push({
          code: "arg-unbounded-int",
          severity: "error",
          subject: `${ixMeta.name}.${param.name}`,
          message: `${ixMeta.name}.${param.name}: raw unbounded Quint integer "${param.kind}" is forbidden on Solana`,
        });
      } else {
        issues.push({
          code: "arg-missing",
          severity: "error",
          subject: `${ixMeta.name}.${param.name}`,
          message: `Instruction "${ix.name}" is missing argument "${param.name}" declared in Quint transition "${ixMeta.name}"`,
        });
      }
    }
    for (const idlArg of ix.arguments) {
      const aNorm = normalizeName(idlArg.name);
      if (!matchedArgs.has(aNorm) && aNorm !== "discriminator") {
        issues.push({
          code: "arg-extra",
          severity: "error",
          subject: `${ix.name}.${idlArg.name}`,
          message: `Codama instruction "${ix.name}" has extra argument "${idlArg.name}" not modeled in Quint transition "${ixMeta.name}"`,
        });
      }
    }
  }

  for (const ix of program.instructions) {
    const norm = normalizeName(ix.name);
    if (!matchedIxs.has(norm) && !unmodeled.has(norm)) {
      issues.push({
        code: "instruction-undocumented",
        severity: "error",
        subject: ix.name,
        message: `Codama instruction "${ix.name}" is not modeled in Quint spec "${meta.module}"`,
      });
    }
  }

  const accountsByNorm = new Map(program.accounts.map((a) => [normalizeName(a.name), a]));
  for (const accMeta of meta.accounts) {
    const idlAcc = accountsByNorm.get(normalizeName(accMeta.name))
      ?? (program.accounts.length === 1 ? program.accounts[0] : undefined);
    const matchedAcc = resolveAccountFieldsOrReport(accMeta.name, idlAcc, definedTypes, issues);
    if (!matchedAcc) continue;
    const { idlAcc: resolvedAcc, fields: idlFields } = matchedAcc;
    for (const field of accMeta.fields) {
      const idlField = idlFields.get(normalizeName(field.name));
      if (!idlField) {
        issues.push({
          code: "account-field-missing",
          severity: "error",
          subject: `${accMeta.name}.${field.name}`,
          message: `Account "${accMeta.name}" field "${field.name}" is missing from Codama accountNode "${resolvedAcc.name}"`,
        });
        continue;
      }
      checkMetaKindParity(
        field.kind,
        idlField.type,
        definedTypes,
        { subject: `${accMeta.name}.${field.name}`, unboundedCode: "account-unbounded-int", mismatchCode: "account-field-type-mismatch" },
        issues,
      );
    }
  }

  const idlErrors = new Set(program.errors.map((e) => normalizeName(e.name)));
  for (const errName of meta.errors) {
    const norm = normalizeName(errName);
    const stripped = norm.replace(/^can_/, "");
    const candidates = [norm, `${norm}_failed`, stripped, `${stripped}_failed`, `${stripped}_refused`];
    if (!candidates.some((c) => idlErrors.has(c))) {
      issues.push({
        code: "error-missing",
        severity: "error",
        subject: errName,
        message: `Error/guard "${errName}" has no matching Codama errorNode`,
      });
    }
  }

  return issues;
}

function solanaFastStamps(root: string, ownerDir: string, clock?: { maxCtimeMs: number }): readonly [string, string][] {
  return computeOwnerFastStamps(
    root,
    [...collectSolanaFiles(ownerDir), ...discoverIdlFiles(ownerDir), ...collectCodamaSdkMarkerFiles(ownerDir)],
    clock,
    ["rustc", "cargo", "cargo-build-sbf", "anchor", "cargo-kani", "cargo-audit", "cargo-deny", "cargo-nextest", "trident"].map((name) => ({ name, path: findBinary(name) })),
  );
}

function solanaInputFingerprint(ownerDir: string, kind: "types" | "tests" | "driver", mode: TestProfile): string | undefined {
  return computeOwnerFingerprint(
    ownerDir,
    [...collectSolanaFiles(ownerDir), ...discoverIdlFiles(ownerDir), ...collectCodamaSdkMarkerFiles(ownerDir)],
    "solana-v2",
    kind,
    mode,
  );
}

function toolVersion(name: string, args: string[], cwd: string): Promise<string | undefined> {
  return probeToolVersion(findBinary(name), args, cwd);
}

async function fingerprintSolidityOrSolanaToolVersions(ownerDir: string): Promise<TargetFingerprint> {
  const cwd = fs.existsSync(ownerDir) ? ownerDir : process.cwd();
  const [rustcVer, cargoVer, anchorVer, sbfVer, kaniVer, auditVer, denyVer] = await Promise.all([
    toolVersion("rustc", ["--version"], cwd),
    toolVersion("cargo", ["--version"], cwd),
    toolVersion("anchor", ["--version"], cwd),
    toolVersion("cargo-build-sbf", ["--version"], cwd),
    findBinary("cargo-kani") ? toolVersion("cargo", ["kani", "--version"], cwd) : Promise.resolve(undefined),
    findBinary("cargo-audit") ? toolVersion("cargo", ["audit", "--version"], cwd) : Promise.resolve(undefined),
    findBinary("cargo-deny") ? toolVersion("cargo", ["deny", "--version"], cwd) : Promise.resolve(undefined),
  ]);
  const extra: Record<string, string> = {};
  if (cargoVer) extra.cargo = cargoVer;
  if (anchorVer) extra.anchor = anchorVer;
  if (sbfVer) extra.sbf = sbfVer;
  if (kaniVer) extra.kani = kaniVer;
  if (auditVer) extra.audit = auditVer;
  if (denyVer) extra.deny = denyVer;
  for (const manifest of ["Anchor.toml", "Cargo.toml", "Cargo.lock", "codama.json"]) {
    const full = path.join(ownerDir, manifest);
    if (fs.existsSync(full)) extra[manifest] = fileDigestIfExists(full);
  }
  return {
    id: "solana",
    version: rustcVer ?? anchorVer ?? "unknown",
    extra,
  };
}

function readOwnerSpecMetas(ownerDir: string): SolanaSpecMeta[] {
  const genDir = path.join(ownerDir, "gen");
  const metas: SolanaSpecMeta[] = [];
  if (!fs.existsSync(genDir)) return metas;
  for (const file of fs.readdirSync(genDir).sort()) {
    if (!file.endsWith("_spec_meta.json")) continue;
    try {
      metas.push(JSON.parse(fs.readFileSync(path.join(genDir, file), "utf8")) as SolanaSpecMeta);
    } catch {
      continue;
    }
  }
  return metas;
}

function evaluateCodamaIdlFiles(
  idlFiles: readonly string[],
  sdkDirs: readonly string[],
  checkParsed: (parsed: unknown) => CodamaParityIssue[],
  summaryForCount: (count: number) => string,
  hashCheck = false,
): StageOutcome | undefined {
  const allIssues: CodamaParityIssue[] = [];
  for (const idlFile of idlFiles) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(idlFile, "utf8")) as unknown;
      if (hashCheck) computeIdlHash(parsed);
    } catch (error) {
      allIssues.push({
        code: "invalid-idl",
        severity: "error",
        subject: path.basename(idlFile),
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    allIssues.push(...checkParsed(parsed));
    for (const sdkDir of sdkDirs) {
      const sdkIssue = checkCodamaSdkHash(parsed, { sdkDir, subject: path.basename(idlFile) });
      if (sdkIssue) allIssues.push(sdkIssue);
    }
  }
  if (!allIssues.length) return undefined;
  return {
    ok: false,
    summary: summaryForCount(allIssues.length),
    detail: allIssues.map((i) => `[${i.code}] ${i.message}`).join("\n"),
    cacheable: false,
  };
}

function runCodamaTypecheckParity(ownerDir: string): StageOutcome | undefined {
  const idlFiles = discoverIdlFiles(ownerDir);
  if (!idlFiles.length) return undefined;
  const metas = readOwnerSpecMetas(ownerDir);
  return evaluateCodamaIdlFiles(
    idlFiles,
    discoverCodamaSdkDirs(ownerDir),
    (parsed) => metas.flatMap((meta) => checkSpecMetaAgainstIdl(meta, parsed)),
    (count) => `Solana Codama IDL parity failed with ${count} issue(s)`,
    true,
  );
}

async function typecheckSolanaOwner(req: TypecheckRequest): Promise<StageOutcome | undefined> {
  const hasManifest = SOLANA_MANIFESTS.some((m) => fs.existsSync(path.join(req.ownerDir, m)));
  if (!hasManifest) return undefined;

  const skipFormat = isFormatSkipped(req.owner.stages);
  const fp = await fingerprintSolidityOrSolanaToolVersions(req.ownerDir);
  const inputs = solanaInputFingerprint(req.ownerDir, "types", "normal");
  const kept = inputs
    ? await entry(req.root, "types", req.dirPrefix, {
      format: "solana-types-v3",
      fp: JSON.stringify(fp),
      inputs,
      skipFormat: String(skipFormat),
    })
    : undefined;
  if (kept && recall<boolean>(req.memory, kept)) {
    return {
      ok: true,
      summary: "Solana program passes policy lint, Codama parity, and cargo clippy",
      detail: "",
      cacheable: true,
    };
  }

  const cargoToml = path.join(req.ownerDir, "Cargo.toml");
  const hasCargo = fs.existsSync(cargoToml);
  const targetFlags = hasCargo
    ? (isWorkspaceManifest(cargoToml) ? ["--workspace"] : ["--manifest-path", cargoToml])
    : [];
  const fmtArgs = !skipFormat && hasCargo && findBinary("rustfmt")
    ? resolveUserCargoFmtArgs(req.ownerDir, cargoToml)
    : undefined;
  const clippyConfDir = hasCargo ? ensureClippyConfDir(req.root, req.ownerDir) : undefined;

  const [policyFailure, parityFailure, fmtRes, clippyFailure] = await Promise.all([
    policyLintStageFailure(req.ownerDir, "solana"),
    Promise.resolve(runCodamaTypecheckParity(req.ownerDir)),
    fmtArgs ? runCargoCommand(fmtArgs, req.ownerDir, undefined, req.memory.actionSignal) : Promise.resolve(undefined),
    hasCargo
      ? runStrictCargoClippy({
        targetFlags,
        ownerDir: req.ownerDir,
        clippyConfDir,
        subject: "Solana program",
        testSubject: "Solana tests",
        signal: req.memory.actionSignal,
      })
      : Promise.resolve(undefined),
  ]);

  if (policyFailure) return policyFailure;
  if (parityFailure) return parityFailure;
  if (fmtRes && !fmtRes.ok) {
    return {
      ok: false,
      summary: "Solana program failed cargo fmt --check",
      detail: fmtRes.output,
      cacheable: false,
    };
  }
  if (clippyFailure) return clippyFailure;

  if (kept) store(req.memory, kept, true);
  return {
    ok: true,
    summary: "Solana program passes policy lint, Codama parity, and cargo clippy",
    detail: "",
    cacheable: true,
  };
}

function isSolanaGenInWorkspace(ownerDir: string, cargoToml: string): boolean {
  if (!fs.existsSync(cargoToml) || !isWorkspaceManifest(cargoToml)) return false;
  try {
    const content = fs.readFileSync(cargoToml, "utf8");
    const membersBlock = /\bmembers\s*=\s*\[([\s\S]*?)\]/.exec(content)?.[1] ?? "";
    const genAbs = path.resolve(ownerDir, "gen");
    for (const match of membersBlock.matchAll(/["']([^"']+)["']/g)) {
      const pattern = match[1]!;
      if (!pattern.includes("*") && path.resolve(ownerDir, pattern) === genAbs) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function buildSolanaReplayCargoArgs(ownerDir: string): string[] | undefined {
  const genManifest = path.join(ownerDir, "gen", "Cargo.toml");
  if (!fs.existsSync(genManifest)) return undefined;
  const ownerManifest = path.join(ownerDir, "Cargo.toml");
  if (isSolanaGenInWorkspace(ownerDir, ownerManifest)) {
    const pkg = readRawCargoPackageName(genManifest);
    if (pkg) return ["test", "-p", pkg, "--test", "solana_replay", "--", "--nocapture"];
  }
  return ["test", "--manifest-path", genManifest, "--test", "solana_replay", "--", "--nocapture"];
}

interface SolanaReplayPrep {
  readonly payload: string;
  readonly cacheEntry: Awaited<ReturnType<typeof entry>> | undefined;
  readonly passMessage: string;
}

function encodeTraceJsonl(moduleName: string, traces: ReplayRequest["traces"]): string {
  return `${traces.map((trace) => JSON.stringify({ module: moduleName, trace }, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).join("\n")}\n`;
}

async function prepareSolanaReplay(req: ReplayRequest): Promise<{ readonly immediate: StageOutcome } | SolanaReplayPrep> {
  const genManifest = path.join(req.ownerDir, "gen", "Cargo.toml");
  if (!fs.existsSync(genManifest)) {
    return { immediate: { ok: false, summary: `missing generated Solana crate at ${genManifest}`, cacheable: false } };
  }
  const payload = encodeTraceJsonl(req.spec.name, req.traces);
  const genDir = path.join(req.ownerDir, "gen");
  const genFiles = collectOwnerFiles(genDir, SKIP_DIRS, (n) => n.endsWith(".rs") || n === "Cargo.toml");
  const genFp = computeOwnerFingerprint(genDir, genFiles, "solana-replay-v1", "tests", "normal");
  const toolFp = await fingerprintSolidityOrSolanaToolVersions(req.ownerDir);
  const relOwner = path.relative(req.root, req.ownerDir).replaceAll(path.sep, "/");
  const cacheEntry = genFp
    ? await entry(req.root, "action", `solana-replay:${relOwner}:${req.spec.name}`, {
      format: "solana-replay-v1",
      fp: JSON.stringify(toolFp),
      inputs: genFp,
      traceHash: digest(payload),
      wire: String(Boolean(req.wireRoundtrip)),
    }, false)
    : undefined;
  const passMessage = `generated Solana core agrees with Quint on ${req.traces.length} traces${req.wireRoundtrip ? " (with JSON wire roundtrip)" : ""}`;
  if (cacheEntry && recall<boolean>(req.memory, cacheEntry)) {
    return { immediate: { ok: true, summary: `${passMessage} (cached)`, cacheable: true } };
  }
  return { payload, cacheEntry, passMessage };
}

async function executeSolanaReplayGroup(
  items: readonly ({ readonly req: ReplayRequest; readonly resolve: (outcome: StageOutcome) => void } & SolanaReplayPrep)[],
): Promise<void> {
  if (!items.length) return;
  const lead = items[0]!.req;
  const cargoArgs = buildSolanaReplayCargoArgs(lead.ownerDir);
  if (!cargoArgs) {
    for (const item of items) {
      item.resolve({ ok: false, summary: "missing generated Solana crate", cacheable: false });
    }
    return;
  }

  const runBatch = async (subset: typeof items, suffix: string) => {
    const file = path.join(cacheDirectory(lead.root), `replay-solana-${suffix}.jsonl`);
    writeWhole(file, subset.map((i) => i.payload).join(""));
    return runCargoCommand(
      cargoArgs,
      lead.ownerDir,
      {
        VIBESTACK_REPLAY_TRACES: file,
        ...(lead.wireRoundtrip ? { VIBESTACK_WIRE_ROUNDTRIP: "1" } : {}),
      },
      lead.memory.actionSignal,
    );
  };

  const tag = items.length === 1
    ? lead.spec.name
    : `grp-${digest(items.map((i) => i.req.spec.name).join(",")).slice(0, 10)}`;
  const combined = await runBatch(items, tag);
  if (combined.ok) {
    for (const item of items) {
      if (item.cacheEntry) store(item.req.memory, item.cacheEntry, true);
      item.resolve({ ok: true, summary: item.passMessage, cacheable: true });
    }
    return;
  }

  if (items.length === 1) {
    items[0]!.resolve({
      ok: false,
      summary: `generated Solana core disagreed with Quint on ${lead.spec.name}`,
      detail: combined.output,
      cacheable: false,
    });
    return;
  }

  for (const item of items) {
    const single = await runBatch([item], item.req.spec.name);
    if (single.ok) {
      if (item.cacheEntry) store(item.req.memory, item.cacheEntry, true);
      item.resolve({ ok: true, summary: item.passMessage, cacheable: true });
    } else {
      item.resolve({
        ok: false,
        summary: `generated Solana core disagreed with Quint on ${item.req.spec.name}`,
        detail: single.output,
        cacheable: false,
      });
    }
  }
}

export async function replaySolanaBatch(reqs: readonly ReplayRequest[]): Promise<StageOutcome[]> {
  return runGroupedReplayBatch(reqs, prepareSolanaReplay, executeSolanaReplayGroup);
}

async function replaySolanaOwner(req: ReplayRequest): Promise<StageOutcome> {
  const [outcome] = await replaySolanaBatch([req]);
  return outcome ?? { ok: false, summary: `Solana replay produced no outcome for ${req.spec.name}`, cacheable: false };
}

export function solanaProptestCasesForMode(mode: TestProfile): number {
  return mode === "nightly" ? 2048 : 256;
}

async function testSolanaOwner(req: TestRequest): Promise<StageOutcome | undefined> {
  const cargoToml = path.join(req.ownerDir, "Cargo.toml");
  const genManifest = path.join(req.ownerDir, "gen", "Cargo.toml");
  const hasOwner = fs.existsSync(cargoToml);
  const proptestEnabled = req.owner.faces.proptest !== false;
  const hasGenProps = proptestEnabled && fs.existsSync(genManifest) && fs.existsSync(path.join(req.ownerDir, "gen", "tests", "solana_properties.rs"));
  if (!hasOwner && !hasGenProps) return undefined;

  const toolFp = await fingerprintSolidityOrSolanaToolVersions(req.ownerDir);
  const inputHash = solanaInputFingerprint(req.ownerDir, "tests", req.mode);
  const cacheRec = !req.fresh && inputHash
    ? await entry(req.root, "tests", req.dirPrefix, {
      format: "solana-tests-v4",
      fp: JSON.stringify(toolFp),
      inputs: inputHash,
      mode: req.mode,
      proptest: String(proptestEnabled),
    })
    : undefined;
  if (cacheRec && recall<boolean>(req.memory, cacheRec)) {
    return { ok: true, summary: "Solana Mollusk/unit tests pass (cached)", detail: "", cacheable: true };
  }

  const useNextest = Boolean(findBinary("cargo-nextest"));
  const runner = useNextest ? ["nextest", "run", "--no-tests=pass"] : ["test"];
  const wsMode = hasOwner && isWorkspaceManifest(cargoToml);
  const suites: { readonly args: string[]; readonly failMsg: string }[] = [];

  if (hasOwner) {
    const ownerArgs = wsMode ? [...runner, "--workspace"] : [...runner, "--manifest-path", cargoToml];
    if (!useNextest && !workspaceHasDoctests(req.ownerDir)) ownerArgs.push("--all-targets");
    suites.push({ args: ownerArgs, failMsg: "Solana Mollusk/unit tests failed" });
  }
  if (hasGenProps && !(wsMode && isSolanaGenInWorkspace(req.ownerDir, cargoToml))) {
    suites.push({
      args: [...runner, "--manifest-path", genManifest, "--test", "solana_properties"],
      failMsg: "Solana generated property tests failed",
    });
  }

  const testEnv: Record<string, string> = {
    ...(process.env.PROPTEST_CASES ? {} : { PROPTEST_CASES: String(solanaProptestCasesForMode(req.mode)) }),
  };

  for (const suite of suites) {
    const res = await runCargoCommand(suite.args, req.ownerDir, testEnv, req.memory.actionSignal);
    if (!res.ok) return { ok: false, summary: suite.failMsg, detail: res.output, cacheable: false };
  }

  if (cacheRec) store(req.memory, cacheRec, true);
  return {
    ok: true,
    summary: `Solana Mollusk/unit tests pass${useNextest ? " (nextest)" : ""}`,
    detail: "",
    cacheable: true,
  };
}

function findAnchorRoot(ownerDir: string): string | undefined {
  if (fs.existsSync(path.join(ownerDir, "Anchor.toml"))) return ownerDir;
  const wsRoot = resolveCargoWorkspaceRoot(ownerDir);
  if (fs.existsSync(path.join(wsRoot, "Anchor.toml"))) return wsRoot;
  return undefined;
}

function cargoUsesAnchorLang(ownerDir: string): boolean {
  const cargoToml = path.join(ownerDir, "Cargo.toml");
  if (!fs.existsSync(cargoToml)) return false;
  try {
    return /\banchor-lang\b/.test(fs.readFileSync(cargoToml, "utf8"));
  } catch {
    return false;
  }
}

export async function checkAnchorIdlDrift(
  ownerDir: string,
  root: string,
  signal?: AbortSignal,
): Promise<StageOutcome | undefined> {
  const anchorRoot = findAnchorRoot(ownerDir);
  if (!anchorRoot || !cargoUsesAnchorLang(ownerDir)) return undefined;
  const anchorExe = findBinary("anchor");
  if (!anchorExe) return undefined;
  const committedFiles = discoverIdlFiles(ownerDir);
  if (!committedFiles.length) return undefined;

  const outDir = cacheDirectory(root);
  fs.mkdirSync(outDir, { recursive: true });
  const builtPath = path.join(outDir, `anchor-idl-${digest(ownerDir).slice(0, 8)}.json`);
  if (fs.existsSync(builtPath)) fs.rmSync(builtPath, { force: true });

  const r = await exec(anchorExe, ["idl", "build", "--out", builtPath], anchorRoot, process.env, undefined, signal);
  if (r.status !== 0 || r.stopped || !fs.existsSync(builtPath)) {
    const out = `${r.stdout}\n${r.stderr}`.trim();
    return {
      ok: false,
      summary: "Anchor IDL build failed during drift check",
      detail: r.stopped ? `${r.stopped}\n${out}`.trim() : out,
      cacheable: false,
    };
  }

  let builtHash: string;
  try {
    builtHash = computeIdlHash(JSON.parse(fs.readFileSync(builtPath, "utf8")) as unknown);
  } catch (error) {
    return {
      ok: false,
      summary: "Anchor IDL build produced invalid JSON",
      detail: error instanceof Error ? error.message : String(error),
      cacheable: false,
    };
  }

  for (const idlFile of committedFiles) {
    try {
      const committedHash = computeIdlHash(JSON.parse(fs.readFileSync(idlFile, "utf8")) as unknown);
      if (committedHash === builtHash) {
        return { ok: true, summary: "Anchor IDL matches committed IDL", detail: "", cacheable: true };
      }
    } catch {
      continue;
    }
  }

  return {
    ok: false,
    summary: "Anchor IDL drift detected: committed IDL does not match `anchor idl build`",
    detail: `Rebuild and commit the updated IDL with \`anchor idl build --out ${path.relative(anchorRoot, committedFiles[0]!)}\`.`,
    cacheable: false,
  };
}

export function parseCargoAuditJson(stdout: string): { readonly ok: boolean; readonly advisories: readonly string[] } {
  const start = stdout.indexOf("{");
  if (start < 0) {
    return { ok: false, advisories: ["[parse-error] cargo-audit produced no JSON output"] };
  }
  try {
    const parsed = JSON.parse(stdout.slice(start)) as {
      vulnerabilities?: {
        list?: { advisory?: { id?: string; title?: string }; package?: { name?: string; version?: string } }[];
      };
    } | null;
    if (!parsed || typeof parsed !== "object" || !("vulnerabilities" in parsed)) {
      return { ok: false, advisories: ["[parse-error] cargo-audit JSON report is missing `vulnerabilities`"] };
    }
    const list = Array.isArray(parsed.vulnerabilities?.list) ? parsed.vulnerabilities.list : [];
    const advisories = list.map((v) => {
      const id = v.advisory?.id ?? "RUSTSEC";
      const title = v.advisory?.title ?? "vulnerability";
      const pkg = v.package?.name ? ` (${v.package.name}@${v.package.version ?? "?"})` : "";
      return `[${id}]${pkg} ${title}`;
    });
    return { ok: advisories.length === 0, advisories };
  } catch (error) {
    return {
      ok: false,
      advisories: [`[parse-error] cargo-audit produced malformed JSON: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
}

function findCargoLockfile(ownerDir: string): string | undefined {
  const local = path.join(ownerDir, "Cargo.lock");
  if (fs.existsSync(local)) return local;
  const ws = path.join(resolveCargoWorkspaceRoot(ownerDir), "Cargo.lock");
  if (fs.existsSync(ws)) return ws;
  return undefined;
}

export async function runCargoSecurityAudit(req: VerifyRequest, explicit: boolean): Promise<StageOutcome | undefined> {
  const lockfile = findCargoLockfile(req.ownerDir);
  if (!lockfile) {
    if (!explicit) return undefined;
    return { ok: true, summary: "Cargo security audit skipped (no Cargo.lock found)", detail: "", cacheable: false };
  }

  const hasDenyCfg = fs.existsSync(path.join(req.ownerDir, "deny.toml"))
    || fs.existsSync(path.join(resolveCargoWorkspaceRoot(req.ownerDir), "deny.toml"));
  const denyExe = hasDenyCfg ? findBinary("cargo-deny") : undefined;
  const auditExe = findBinary("cargo-audit");

  if (!denyExe && !auditExe) {
    if (!explicit) return undefined;
    const strict = Boolean(process.env.CI);
    return {
      ok: !strict,
      summary: strict
        ? "cargo-audit is not installed (required when verify is \"audit\" in CI)"
        : "Cargo security audit skipped (cargo-audit / cargo-deny not installed)",
      detail: "Install with `cargo install cargo-audit` or `cargo install cargo-deny`.",
      cacheable: false,
    };
  }

  const summaries: string[] = [];
  if (denyExe) {
    const r = await runCargoCommand(["deny", "check", "advisories"], req.ownerDir, undefined, req.memory.actionSignal);
    if (!r.ok) {
      return { ok: false, summary: "cargo-deny advisory check failed", detail: r.output, cacheable: false };
    }
    summaries.push("cargo-deny passed");
  }

  if (auditExe) {
    const offlineArgs = ["audit", "-f", lockfile, "--json", "--no-fetch"];
    const baseArgs = process.env.VIBESTACK_OFFLINE === "1" ? offlineArgs : ["audit", "-f", lockfile, "--json"];
    let r = await exec(auditExe, baseArgs, req.ownerDir, process.env, undefined, req.memory.actionSignal);
    const firstOut = `${r.stdout}\n${r.stderr}`;
    if (r.status !== 0 && !r.stdout.includes('"vulnerabilities"') && !baseArgs.includes("--no-fetch") && /network|fetch|git|connect|resolve/i.test(firstOut)) {
      r = await exec(auditExe, offlineArgs, req.ownerDir, process.env, undefined, req.memory.actionSignal);
    }
    if (r.stopped || (r.status !== 0 && !r.stdout.includes('"vulnerabilities"'))) {
      const out = `${r.stdout}\n${r.stderr}`.trim();
      if (!explicit && /advisory database|couldn't fetch|not found/i.test(out)) {
        return undefined;
      }
      return {
        ok: false,
        summary: "cargo-audit failed",
        detail: r.stopped ? `${r.stopped}\n${out}`.trim() : out,
        cacheable: false,
      };
    }
    const parsed = parseCargoAuditJson(r.stdout);
    if (!parsed.ok) {
      return {
        ok: false,
        summary: `cargo-audit found ${parsed.advisories.length} advisory(ies)`,
        detail: parsed.advisories.join("\n"),
        cacheable: false,
      };
    }
    summaries.push("cargo-audit passed (0 advisories)");
  }

  return { ok: true, summary: summaries.join("; "), detail: "", cacheable: true };
}

async function verifySolanaOwner(req: VerifyRequest): Promise<StageOutcome | undefined> {
  const idlFiles = discoverIdlFiles(req.ownerDir);
  const sdkDirs = discoverCodamaSdkDirs(req.ownerDir);
  if (idlFiles.length) {
    const ownedModules = new Set(readOwnerSpecMetas(req.ownerDir).map((m) => m.module));
    const activeModels = [...req.models.values()].filter((model) => {
      if (model.kind || model.name === "num") return false;
      return ownedModules.size === 0 || ownedModules.has(model.name);
    });
    const parityFail = evaluateCodamaIdlFiles(
      idlFiles,
      sdkDirs,
      (parsed) => activeModels.flatMap((model) => validateCodamaParity(model.ir, parsed)),
      (count) => `Codama IDL parity check found ${count} issue(s)`,
    );
    if (parityFail) return parityFail;
  }

  const isNightly = (req as VerifyRequest & { readonly mode?: TestProfile }).mode === "nightly"
    || process.env.VIBESTACK_NIGHTLY === "1";
  const mode = req.owner.stages.verify;
  const auditMode = req.owner.stages.audit;
  const fp = await fingerprintSolidityOrSolanaToolVersions(req.ownerDir);
  const inputs = solanaInputFingerprint(req.ownerDir, "types", isNightly ? "nightly" : "normal");

  if (idlFiles.length && findAnchorRoot(req.ownerDir) && cargoUsesAnchorLang(req.ownerDir) && findBinary("anchor")) {
    const idlKept = inputs
      ? await entry(req.root, "action", `solana-verify-anchor-idl:${req.dirPrefix}`, {
        format: "solana-verify-anchor-idl-v1",
        fp: JSON.stringify(fp),
        inputs,
      }, false)
      : undefined;
    if (!idlKept || !recall<boolean>(req.memory, idlKept)) {
      const drift = await checkAnchorIdlDrift(req.ownerDir, req.root, req.memory.actionSignal);
      if (drift && !drift.ok) return drift;
      if (drift?.ok && idlKept) store(req.memory, idlKept, true);
    }
  }

  const summaries: string[] = [];
  let allCacheable = true;
  const collectOutcome = (outcome: StageOutcome | undefined): StageOutcome | undefined => {
    if (!outcome) return undefined;
    if (!outcome.ok) return outcome;
    summaries.push(outcome.summary);
    if (outcome.cacheable === false) allCacheable = false;
    return undefined;
  };

  if (mode === "kani" || mode === "verus") {
    const kept = inputs
      ? await entry(req.root, "action", `solana-verify-${mode}:${req.dirPrefix}`, { format: `solana-verify-${mode}-v1`, fp: JSON.stringify(fp), inputs }, false)
      : undefined;
    const failed = collectOutcome(await runKaniOrVerusVerify({ mode, req, kept, allowMissingLocally: true, kaniArgs: ["kani", "--workspace"] }));
    if (failed) return failed;
  }

  const hasTrident = fs.existsSync(path.join(req.ownerDir, "Trident.toml"))
    || fs.existsSync(path.join(req.ownerDir, "trident-tests"));
  if (hasTrident && isNightly) {
    const tridentExe = findBinary("trident");
    if (!tridentExe) {
      const failed = collectOutcome({
        ok: !process.env.CI,
        summary: "Trident skipped (not installed; install with `cargo install trident-cli`)",
        detail: "Install Trident CLI (`cargo install trident-cli`) to run nightly Solana fuzzing.",
        cacheable: false,
      });
      if (failed) return failed;
    } else {
      const kept = inputs
        ? await entry(req.root, "action", `solana-verify-trident:${req.dirPrefix}`, { format: "solana-verify-trident-v1", fp: JSON.stringify(fp), inputs }, false)
        : undefined;
      if (kept && recall<boolean>(req.memory, kept)) {
        summaries.push("Trident fuzz campaign passed (cached)");
      } else {
        const failed = collectOutcome(await runVerifyTool(
          tridentExe,
          ["fuzz", "run"],
          req.ownerDir,
          "Trident fuzz campaign passed",
          "Trident fuzz campaign found counterexamples",
          req.memory.actionSignal,
          () => { if (kept) store(req.memory, kept, true); },
        ));
        if (failed) return failed;
      }
    }
  }

  if (auditMode !== "skip" && (mode === "audit" || auditMode !== undefined)) {
    const failed = collectOutcome(await runCargoSecurityAudit(req, mode === "audit"));
    if (failed) return failed;
  }

  if (summaries.length) {
    return { ok: true, summary: summaries.join("; "), detail: "", cacheable: allCacheable };
  }
  return undefined;
}

export const solanaTarget: TargetBackend = {
  id: "solana",
  label: "Solana (Anchor / Codama)",
  mode: "contract-conformance",
  extensions: SOLANA_EXTENSIONS,
  manifestFiles: SOLANA_MANIFESTS,
  lockFiles: SOLANA_LOCKFILES,
  ignoreDirs: SOLANA_IGNORE_DIRS,
  emitOwner: emitSolanaOwner,
  replay: replaySolanaOwner,
  typecheck: typecheckSolanaOwner,
  runTests: testSolanaOwner,
  verify: verifySolanaOwner,
  fingerprint: fingerprintSolidityOrSolanaToolVersions,
  fastStamps: solanaFastStamps,
  inputFingerprint: solanaInputFingerprint,
  isTestFile(relPosixPath: string): boolean {
    return /(?:^|\/)tests\/.*\.rs$/.test(relPosixPath) || /_test\.rs$/.test(relPosixPath);
  },
};
