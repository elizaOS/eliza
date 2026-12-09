import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { entry, recall, store } from "../cache.ts";
import { SENDER } from "../gen/classify.ts";
import type { Json } from "../gen/types.ts";
import { policyLintStageFailure } from "../lint-polyglot.ts";
import type { TestProfile } from "../testing/profile.ts";
import { fileDigestIfExists } from "../util.ts";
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
import {
  BYTES_ALIASES,
  checkCodamaArrayNode,
  checkScalarCodamaParity,
  collectQuintErrorVariants,
  computeIdlHash,
  indexDefinedTypes,
  normalizeName,
  normalizeToCodama,
  PUBKEY_ALIASES,
  resolveAccountFieldsOrReport,
  SOLANA_INT_FORMATS,
  unwrapCodamaType,
  validateCodamaParity,
  type CodamaParityIssue,
  type CodamaTypeNode,
} from "./solana-idl.ts";
import type {
  EmitContext,
  EmitResult,
  EmittedFile,
  ModuleIR,
  StageOutcome,
  TargetBackend,
  TargetFingerprint,
  TestRequest,
  TypecheckRequest,
  VerifyRequest,
} from "./types.ts";

const SOLANA_EXTENSIONS = [".rs"] as const;
const SOLANA_MANIFESTS = ["Anchor.toml", "Cargo.toml", "codama.json"] as const;
const SOLANA_LOCKFILES = ["Cargo.lock"] as const;
const SOLANA_IGNORE_DIRS = ["target", ".anchor", "test-ledger"] as const;
const SKIP_DIRS = new Set(["target", ".anchor", "test-ledger", ".git", "node_modules", ".spec-cache", ".turbo"]);

export interface SolanaSpecMeta {
  readonly module: string;
  readonly source: string;
  readonly instructions: readonly {
    readonly name: string;
    readonly normalizedName: string;
    readonly hasSigner: boolean;
    readonly guard?: string;
    readonly params: readonly { readonly name: string; readonly kind: string }[];
  }[];
  readonly accounts: readonly {
    readonly name: string;
    readonly fields: readonly { readonly name: string; readonly kind: string }[];
  }[];
  readonly errors: readonly string[];
  readonly invariants: readonly { readonly name: string; readonly citation: string }[];
}

function cargoExtraDirs(): string[] {
  return [
    path.join(os.homedir(), ".cargo", "bin"),
    path.join(os.homedir(), ".local", "share", "solana", "install", "active_release", "bin"),
  ];
}

function findBinary(name: string): string | undefined {
  return findBinaryIn(name, cargoExtraDirs());
}

function describeQuintMetaType(ir: ModuleIR, t: Json): string {
  if (!t || typeof t !== "object") return "unknown";
  if (t.kind === "const") {
    const def = ir.typedefs.find((d) => d.name === t.name || d.base === t.name);
    const base = def?.base ?? String(t.name).split("::").pop() ?? String(t.name);
    return base;
  }
  const nk = ir.types.numericKind(t);
  if (nk) return nk;
  const resolved = ir.types.resolve(t);
  if (resolved.kind === "list") return `List[${describeQuintMetaType(ir, resolved.elem)}]`;
  if (resolved.kind === "set") return `Set[${describeQuintMetaType(ir, resolved.elem)}]`;
  if (resolved.kind === "fun") return `Map[${describeQuintMetaType(ir, resolved.arg)}, ${describeQuintMetaType(ir, resolved.res)}]`;
  return String(resolved.kind ?? "unknown");
}

export function buildSolanaSpecMeta(ir: ModuleIR): SolanaSpecMeta {
  const instructions = ir.roles.transitions.map((t) => ({
    name: t.name,
    normalizedName: normalizeName(t.name),
    hasSigner: t.params.some((p) => p.name === SENDER),
    ...(t.guard ? { guard: t.guard } : {}),
    params: t.params
      .filter((p) => p.name !== SENDER)
      .map((p) => ({ name: p.name, kind: describeQuintMetaType(ir, p.type) })),
  }));

  const accounts: { name: string; fields: { name: string; kind: string }[] }[] = [];
  if (ir.roles.stateType) {
    const stateDecl = ir.roles.stateType.kind === "const"
      ? ir.types.typedef(ir.roles.stateType.name)
      : ir.types.named(ir.roles.stateType, "rec");
    const resolvedState = stateDecl ? ir.types.resolve(stateDecl.type) : ir.types.resolve(ir.roles.stateType);
    if (resolvedState.kind === "rec") {
      for (const f of ir.types.fields(resolvedState)) {
        const fRes = ir.types.resolve(f.fieldType);
        if (fRes.kind === "fun") {
          const valDecl = fRes.res.kind === "const"
            ? ir.types.typedef(fRes.res.name)
            : ir.types.named(fRes.res, "rec");
          const valRes = valDecl ? ir.types.resolve(valDecl.type) : ir.types.resolve(fRes.res);
          if (valRes.kind === "rec") {
            accounts.push({
              name: valDecl?.base ?? valDecl?.name ?? f.fieldName,
              fields: ir.types.fields(valRes).map((af) => ({ name: af.fieldName, kind: describeQuintMetaType(ir, af.fieldType) })),
            });
          }
        }
      }
      if (!accounts.length) {
        accounts.push({
          name: ir.name,
          fields: ir.types.fields(resolvedState).map((sf) => ({ name: sf.fieldName, kind: describeQuintMetaType(ir, sf.fieldType) })),
        });
      }
    }
  }

  const errors: string[] = [
    ...ir.roles.transitions.flatMap((t) => (t.guard ? [t.guard] : [])),
    ...collectQuintErrorVariants(ir).map((e) => e.variant),
  ];

  const invariants = ir.roles.always.map((rule) => {
    const orig = ir.origin(rule);
    return {
      name: rule,
      citation: orig ? `${ir.source}, "${orig.rule}"` : `${ir.source}, "${rule}"`,
    };
  });

  return {
    module: ir.name,
    source: ir.source,
    instructions,
    accounts,
    errors: [...new Set(errors)],
    invariants,
  };
}

export function emitSolanaOwner(ctx: EmitContext): EmitResult {
  const files: EmittedFile[] = [];
  const specs = new Map(ctx.specs.map((s) => [s.name, s]));
  for (const name of ctx.needed) {
    const spec = specs.get(name);
    const model = ctx.models.get(name);
    if (!spec || !model || model.kind || name === "num") continue;
    const meta = buildSolanaSpecMeta(model.ir);
    files.push({
      path: `${name}_spec_meta.json`,
      content: `${JSON.stringify(meta, null, 2)}\n`,
    });
  }
  return { files };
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
    [...collectSolanaFiles(ownerDir), ...discoverIdlFiles(ownerDir)],
    clock,
    ["rustc", "cargo", "cargo-build-sbf", "anchor", "cargo-kani"].map((name) => ({ name, path: findBinary(name) })),
  );
}

function solanaInputFingerprint(ownerDir: string, kind: "types" | "tests" | "driver", mode: TestProfile): string | undefined {
  return computeOwnerFingerprint(ownerDir, [...collectSolanaFiles(ownerDir), ...discoverIdlFiles(ownerDir)], "solana-v1", kind, mode);
}

function toolVersion(name: string, args: string[], cwd: string): Promise<string | undefined> {
  return probeToolVersion(findBinary(name), args, cwd);
}

async function fingerprintSolidityOrSolanaToolVersions(ownerDir: string): Promise<TargetFingerprint> {
  const cwd = fs.existsSync(ownerDir) ? ownerDir : process.cwd();
  const [rustcVer, cargoVer, anchorVer, sbfVer, kaniVer] = await Promise.all([
    toolVersion("rustc", ["--version"], cwd),
    toolVersion("cargo", ["--version"], cwd),
    toolVersion("anchor", ["--version"], cwd),
    toolVersion("cargo-build-sbf", ["--version"], cwd),
    findBinary("cargo-kani") ? toolVersion("cargo", ["kani", "--version"], cwd) : Promise.resolve(undefined),
  ]);
  const extra: Record<string, string> = {};
  if (cargoVer) extra.cargo = cargoVer;
  if (anchorVer) extra.anchor = anchorVer;
  if (sbfVer) extra.sbf = sbfVer;
  if (kaniVer) extra.kani = kaniVer;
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

function runCargo(
  args: string[],
  cwd: string,
  cancellation?: AbortSignal,
): Promise<{ ok: boolean; output: string }> {
  return runCargoCommand(args, cwd, undefined, cancellation);
}

function runCodamaTypecheckParity(ownerDir: string): StageOutcome | undefined {
  const idlFiles = discoverIdlFiles(ownerDir);
  if (!idlFiles.length) return undefined;

  const genDir = path.join(ownerDir, "gen");
  const metas: SolanaSpecMeta[] = [];
  if (fs.existsSync(genDir)) {
    for (const file of fs.readdirSync(genDir).sort()) {
      if (!file.endsWith("_spec_meta.json")) continue;
      try {
        metas.push(JSON.parse(fs.readFileSync(path.join(genDir, file), "utf8")) as SolanaSpecMeta);
      } catch {
        continue;
      }
    }
  }

  const allIssues: CodamaParityIssue[] = [];
  for (const idlFile of idlFiles) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(idlFile, "utf8")) as unknown;
      computeIdlHash(parsed);
    } catch (error) {
      allIssues.push({
        code: "invalid-idl",
        severity: "error",
        subject: path.basename(idlFile),
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    for (const meta of metas) {
      allIssues.push(...checkSpecMetaAgainstIdl(meta, parsed));
    }
  }

  if (allIssues.length) {
    return {
      ok: false,
      summary: `Solana Codama IDL parity failed with ${allIssues.length} issue(s)`,
      detail: allIssues.map((i) => `[${i.code}] ${i.message}`).join("\n"),
      cacheable: false,
    };
  }
  return undefined;
}

async function typecheckSolanaOwner(req: TypecheckRequest): Promise<StageOutcome | undefined> {
  const hasManifest = SOLANA_MANIFESTS.some((m) => fs.existsSync(path.join(req.ownerDir, m)));
  if (!hasManifest) return undefined;

  const fp = await fingerprintSolidityOrSolanaToolVersions(req.ownerDir);
  const inputs = solanaInputFingerprint(req.ownerDir, "types", "normal");
  const kept = inputs
    ? await entry(req.root, "types", req.dirPrefix, { format: "solana-types-v2", fp: JSON.stringify(fp), inputs })
    : undefined;
  if (kept && recall<boolean>(req.memory, kept)) {
    return {
      ok: true,
      summary: "Solana program passes policy lint, Codama parity, and cargo clippy",
      detail: "",
      cacheable: true,
    };
  }

  const policyFailure = await policyLintStageFailure(req.ownerDir, "solana");
  if (policyFailure) return policyFailure;

  const parityFailure = runCodamaTypecheckParity(req.ownerDir);
  if (parityFailure) return parityFailure;

  const cargoToml = path.join(req.ownerDir, "Cargo.toml");
  if (fs.existsSync(cargoToml)) {
    const clippy = await runCargo(["clippy", "--workspace", "--", "-D", "warnings"], req.ownerDir, req.memory.actionSignal);
    if (!clippy.ok) {
      return {
        ok: false,
        summary: "Solana program failed cargo clippy",
        detail: clippy.output,
        cacheable: false,
      };
    }
  }

  if (kept) store(req.memory, kept, true);
  return {
    ok: true,
    summary: "Solana program passes policy lint, Codama parity, and cargo clippy",
    detail: "",
    cacheable: true,
  };
}

async function testSolanaOwner(req: TestRequest): Promise<StageOutcome | undefined> {
  const cargoToml = path.join(req.ownerDir, "Cargo.toml");
  if (!fs.existsSync(cargoToml)) return undefined;

  const fp = await fingerprintSolidityOrSolanaToolVersions(req.ownerDir);
  const inputs = solanaInputFingerprint(req.ownerDir, "tests", req.mode);
  const kept = !req.fresh && inputs
    ? await entry(req.root, "tests", req.dirPrefix, { format: "solana-tests-v1", fp: JSON.stringify(fp), inputs, mode: req.mode })
    : undefined;
  if (kept && recall<boolean>(req.memory, kept)) {
    return { ok: true, summary: "Solana Mollusk/unit tests pass (cached)", detail: "", cacheable: true };
  }

  const r = await runCargo(["test", "--manifest-path", cargoToml], req.ownerDir, req.memory.actionSignal);
  if (r.ok && kept) store(req.memory, kept, true);
  return {
    ok: r.ok,
    summary: r.ok ? "Solana Mollusk/unit tests pass" : "Solana Mollusk/unit tests failed",
    detail: r.ok ? "" : r.output,
    cacheable: r.ok,
  };
}

async function verifySolanaOwner(req: VerifyRequest): Promise<StageOutcome | undefined> {
  const idlFiles = discoverIdlFiles(req.ownerDir);
  if (idlFiles.length) {
    const allIssues: CodamaParityIssue[] = [];
    for (const idlFile of idlFiles) {
      const parsed = JSON.parse(fs.readFileSync(idlFile, "utf8")) as unknown;
      for (const model of req.models.values()) {
        if (model.kind || model.name === "num") continue;
        allIssues.push(...validateCodamaParity(model.ir, parsed));
      }
    }
    if (allIssues.length) {
      return {
        ok: false,
        summary: `Codama IDL parity check found ${allIssues.length} issue(s)`,
        detail: allIssues.map((i) => `[${i.code}] ${i.message}`).join("\n"),
        cacheable: false,
      };
    }
  }

  const mode = req.owner.stages.verify;
  const fp = await fingerprintSolidityOrSolanaToolVersions(req.ownerDir);
  const inputs = solanaInputFingerprint(req.ownerDir, "types", "normal");

  if (mode === "kani") {
    if (!findBinary("cargo-kani")) {
      const strict = Boolean(process.env.CI);
      return {
        ok: !strict,
        summary: strict
          ? "cargo-kani is not installed"
          : "Kani skipped (not installed; install with `cargo install --locked kani-verifier && cargo kani setup`)",
        detail: "Install Kani with `cargo install --locked kani-verifier && cargo kani setup`.",
        cacheable: false,
      };
    }
    const kept = inputs
      ? await entry(req.root, "action", `solana-verify-kani:${req.dirPrefix}`, { format: "solana-verify-kani-v1", fp: JSON.stringify(fp), inputs }, false)
      : undefined;
    if (kept && recall<boolean>(req.memory, kept)) {
      return { ok: true, summary: "Kani proofs verified (cached)", detail: "", cacheable: true };
    }
    const r = await runCargo(["kani", "--workspace"], req.ownerDir, req.memory.actionSignal);
    return finishVerifyOutcome(r.ok, r.output, "Kani proofs verified", "Kani verification failed", () => {
      if (kept) store(req.memory, kept, true);
    });
  }

  const hasTrident = fs.existsSync(path.join(req.ownerDir, "Trident.toml"))
    || fs.existsSync(path.join(req.ownerDir, "trident-tests"));
  if (hasTrident && process.env.VIBESTACK_NIGHTLY === "1") {
    const tridentExe = findBinary("trident");
    if (!tridentExe) {
      return {
        ok: !process.env.CI,
        summary: "Trident skipped (not installed; install with `cargo install trident-cli`)",
        detail: "Install Trident CLI (`cargo install trident-cli`) to run nightly Solana fuzzing.",
        cacheable: false,
      };
    }
    const kept = inputs
      ? await entry(req.root, "action", `solana-verify-trident:${req.dirPrefix}`, { format: "solana-verify-trident-v1", fp: JSON.stringify(fp), inputs }, false)
      : undefined;
    if (kept && recall<boolean>(req.memory, kept)) {
      return { ok: true, summary: "Trident fuzz campaign passed (cached)", detail: "", cacheable: true };
    }
    return runVerifyTool(
      tridentExe,
      ["fuzz", "run"],
      req.ownerDir,
      "Trident fuzz campaign passed",
      "Trident fuzz campaign found counterexamples",
      req.memory.actionSignal,
      () => { if (kept) store(req.memory, kept, true); },
    );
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
