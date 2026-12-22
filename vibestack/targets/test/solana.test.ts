import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ResolvedOwnerConfig } from "../../config.ts";
import type { Model } from "../../gen.ts";
import type { Spec } from "../../parse.ts";
import {
  checkCodamaSdkHash,
  computeIdlHash,
  normalizeToCodama,
  readRecordedSdkHash,
  validateCodamaParity,
  type CodamaRootNode,
} from "../solana-idl.ts";
import {
  checkAnchorIdlDrift,
  parseCargoAuditJson,
  solanaProptestCasesForMode,
  solanaTarget,
} from "../solana.ts";
import {
  compileSpecMarkdown,
  createTempTracker,
  makeTestMemory,
  makeTestOwnerConfig,
  writeEmittedFiles,
} from "./_helpers.ts";

const temps = createTempTracker();
const makeTempDir = temps.makeTempDir;
const hasCargo = (...args: string[]) => spawnSync("cargo", [...args, "--version"], { stdio: "ignore" }).status === 0;
const rust = hasCargo() && spawnSync("rustc", ["--version"], { stdio: "ignore" }).status === 0;

afterAll(() => temps.cleanup());

function makeSolanaOwnerConfig(overrides: Partial<ResolvedOwnerConfig> = {}): ResolvedOwnerConfig {
  return makeTestOwnerConfig("solana", "anchor", "cargo", {
    area: "program",
    dir: "programs/vault",
    runtime: "effect",
    ...overrides,
  });
}

const makeMemory = makeTestMemory;

function compileSpecMd(specName: string, specMd: string): Promise<{ specs: Spec[]; models: Map<string, Model>; model: Model }> {
  return compileSpecMarkdown(makeTempDir, specName, specMd, "vs-solana");
}

const SOLANA_VAULT_SPEC = `# Solana Vault

## Types

### Account and instruction types

\`\`\`quint
import num.* from "./num"

type Pubkey = str
type U8 = int

type VaultAccount = {
  authority: Pubkey,
  balance: U64,
  bump: U8
}

type VaultError = InsufficientFunds | Unauthorized

type State = {
  vaults: Pubkey -> VaultAccount,
  totalDeposited: U64
}
\`\`\`

## Initial state

### Empty ledger

\`\`\`quint
pure val initial: State = { vaults: Map(), totalDeposited: 0 }
\`\`\`

## Transitions

### Deposit lamports

\`\`\`quint
pure def canDeposit(s: State, vault: Pubkey, amount: U64, by: Pubkey): bool =
  s.vaults.keys().contains(vault) and amount > 0 and by != ""

pure def deposit(s: State, vault: Pubkey, amount: U64, by: Pubkey): State = {
  val acc = s.vaults.get(vault)
  {
    vaults: s.vaults.put(vault, { ...acc, balance: acc.balance + amount }),
    totalDeposited: s.totalDeposited + amount
  }
}
\`\`\`

### Withdraw lamports

\`\`\`quint
pure def canWithdraw(s: State, vault: Pubkey, amount: U64, by: Pubkey): bool =
  s.vaults.keys().contains(vault)
    and s.vaults.get(vault).authority == by
    and s.vaults.get(vault).balance >= amount

pure def withdraw(s: State, vault: Pubkey, amount: U64, by: Pubkey): State = {
  val acc = s.vaults.get(vault)
  {
    vaults: s.vaults.put(vault, { ...acc, balance: acc.balance - amount }),
    totalDeposited: s.totalDeposited - amount
  }
}
\`\`\`

## Rules

### Non-negative balances

\`\`\`quint
pure def alwaysNonNegative(s: State): bool = s.totalDeposited >= 0
\`\`\`
`;

const UNBOUNDED_SOLANA_SPEC = `# Unbounded Solana Spec

## Types

### Raw int state

\`\`\`quint
type Pubkey = str
type State = { counter: int }
\`\`\`

## Initial state

### Initial

\`\`\`quint
pure val initial: State = { counter: 0 }
\`\`\`

## Transitions

### Increment

\`\`\`quint
pure def increment(s: State, delta: int, by: Pubkey): State =
  { counter: s.counter + delta }
\`\`\`
`;

function makeVaultIx(name: string) {
  return {
    kind: "instructionNode" as const,
    name,
    accounts: [
      { kind: "instructionAccountNode" as const, name: "vault", isWritable: true, isSigner: false },
      { kind: "instructionAccountNode" as const, name: "authority", isWritable: true, isSigner: true },
    ],
    arguments: [
      { kind: "instructionArgumentNode" as const, name: "amount", type: { kind: "numberTypeNode" as const, format: "u64" } },
    ],
  };
}

function validCodamaIdl(): CodamaRootNode {
  return {
    kind: "rootNode",
    standard: "codama",
    version: "1.0.0",
    program: {
      kind: "programNode",
      name: "vault",
      publicKey: "11111111111111111111111111111111",
      instructions: [makeVaultIx("deposit"), makeVaultIx("withdraw")],
      accounts: [
        {
          kind: "accountNode",
          name: "VaultAccount",
          data: {
            kind: "structTypeNode",
            fields: [
              { kind: "structFieldTypeNode", name: "authority", type: { kind: "publicKeyTypeNode" } },
              { kind: "structFieldTypeNode", name: "balance", type: { kind: "numberTypeNode", format: "u64" } },
              { kind: "structFieldTypeNode", name: "bump", type: { kind: "numberTypeNode", format: "u8" } },
            ],
          },
        },
      ],
      definedTypes: [],
      errors: [
        { kind: "errorNode", name: "CanDeposit", code: 6000, message: "Deposit refused" },
        { kind: "errorNode", name: "CanWithdraw", code: 6001, message: "Withdraw refused" },
        { kind: "errorNode", name: "InsufficientFunds", code: 6002, message: "Insufficient funds" },
        { kind: "errorNode", name: "Unauthorized", code: 6003, message: "Unauthorized" },
      ],
    },
  };
}

function validAnchor030Idl() {
  return {
    address: "11111111111111111111111111111111",
    metadata: { name: "vault", version: "0.1.0", spec: "0.1.0" },
    instructions: [
      {
        name: "deposit",
        accounts: [
          { name: "vault", writable: true },
          { name: "authority", writable: true, signer: true },
        ],
        args: [{ name: "amount", type: "u64" }],
      },
      {
        name: "withdraw",
        accounts: [
          { name: "vault", writable: true },
          { name: "authority", writable: true, signer: true },
        ],
        args: [{ name: "amount", type: "u64" }],
      },
    ],
    accounts: [{ name: "VaultAccount", discriminator: [1, 2, 3, 4, 5, 6, 7, 8] }],
    types: [
      {
        name: "VaultAccount",
        type: {
          kind: "struct",
          fields: [
            { name: "authority", type: "pubkey" },
            { name: "balance", type: "u64" },
            { name: "bump", type: "u8" },
          ],
        },
      },
    ],
    errors: [
      { code: 6000, name: "CanDeposit", msg: "Deposit refused" },
      { code: 6001, name: "CanWithdraw", msg: "Withdraw refused" },
      { code: 6002, name: "InsufficientFunds", msg: "Insufficient funds" },
      { code: 6003, name: "Unauthorized", msg: "Unauthorized" },
    ],
  };
}

describe("Solana Codama IDL parity and TargetBackend", () => {
  it.concurrent("passes all 6 structural parity checks for valid Codama v1 and Anchor 0.30+ IDLs", async () => {
    const { model } = await compileSpecMd("vault", SOLANA_VAULT_SPEC);
    const idl = validCodamaIdl();
    const idlHash = computeIdlHash(idl);

    expect(validateCodamaParity(model.ir, idl, { sdkHash: idlHash })).toEqual([]);

    const anchorIdl = validAnchor030Idl();
    const normalized = normalizeToCodama(anchorIdl);
    expect(normalized.kind).toBe("rootNode");
    expect(normalized.program.accounts[0]?.data.kind).toBe("structTypeNode");
    expect(validateCodamaParity(model.ir, anchorIdl)).toEqual([]);
  });

  it.concurrent("preserves Anchor fixed-array lengths, tuple types, and tuple enum variant fields", () => {
    const makeIdl = (size: number) => ({
      address: "11111111111111111111111111111111",
      metadata: { name: "vault" },
      instructions: [{
        name: "deposit",
        accounts: [],
        args: [
          { name: "seed", type: { array: ["u8", size] } },
          { name: "keys", type: { array: ["pubkey", size] } },
          { name: "pair", type: { tuple: ["u64", "bool"] } },
        ],
      }],
      accounts: [],
      types: [{
        name: "Mode",
        type: { kind: "enum", variants: [{ name: "Locked", fields: ["u64", "pubkey"] }, { name: "Open" }] },
      }],
      errors: [],
    });
    const normalized = normalizeToCodama(makeIdl(32));
    const args = normalized.program.instructions[0]?.arguments ?? [];
    expect(args[0]?.type).toEqual({ kind: "bytesTypeNode", count: 32 });
    expect(args[1]?.type).toEqual({ kind: "arrayTypeNode", item: { kind: "publicKeyTypeNode" }, count: 32 });
    expect(args[2]?.type).toEqual({
      kind: "tupleTypeNode",
      items: [{ kind: "numberTypeNode", format: "u64" }, { kind: "booleanTypeNode" }],
    });
    expect(normalized.program.definedTypes[0]?.type.variants?.[0]?.struct?.fields).toEqual([
      { kind: "structFieldTypeNode", name: "0", type: { kind: "numberTypeNode", format: "u64" } },
      { kind: "structFieldTypeNode", name: "1", type: { kind: "publicKeyTypeNode" } },
    ]);
    expect(computeIdlHash(makeIdl(32))).not.toBe(computeIdlHash(makeIdl(64)));
  });

  it.concurrent("enforces all 6 failure modes: instruction, width/unbounded int, P0 signer, account fields, errors, SDK hash", async () => {
    const { model } = await compileSpecMd("vault", SOLANA_VAULT_SPEC);

    const missingIx = structuredClone(validCodamaIdl());
    (missingIx.program.instructions as unknown[]).pop();
    expect(validateCodamaParity(model.ir, missingIx).some((i) => i.code === "instruction-missing" && i.subject === "withdraw")).toBe(true);

    const extraIx = structuredClone(validCodamaIdl());
    (extraIx.program.instructions as unknown[]).push({
      kind: "instructionNode",
      name: "emergencyDrain",
      accounts: [],
      arguments: [],
    });
    expect(validateCodamaParity(model.ir, extraIx).some((i) => i.code === "instruction-undocumented")).toBe(true);
    expect(validateCodamaParity(model.ir, extraIx, { unmodeledInstructions: ["emergencyDrain"] })).toEqual([]);

    const wrongWidth = structuredClone(validCodamaIdl());
    (wrongWidth.program.instructions[0].arguments[0].type as { format?: string }).format = "u128";
    const widthIssues = validateCodamaParity(model.ir, wrongWidth);
    expect(widthIssues.some((i) => i.code === "arg-type-mismatch" && i.message.includes("u64") && i.message.includes("u128"))).toBe(true);

    const missingSigner = structuredClone(validCodamaIdl());
    (missingSigner.program.instructions[1].accounts[1] as { isSigner?: boolean | "either" }).isSigner = false;
    const signerIssues = validateCodamaParity(model.ir, missingSigner);
    expect(signerIssues.some((i) => i.code === "signer-missing" && i.subject === "withdraw")).toBe(true);

    const eitherSigner = structuredClone(validCodamaIdl());
    (eitherSigner.program.instructions[1].accounts[1] as { isSigner?: boolean | "either" }).isSigner = "either";
    expect(validateCodamaParity(model.ir, eitherSigner).some((i) => i.code === "signer-ambiguous")).toBe(true);

    const missingField = structuredClone(validCodamaIdl());
    (missingField.program.accounts[0].data.fields as unknown[]).pop();
    expect(validateCodamaParity(model.ir, missingField).some((i) => i.code === "account-field-missing" && i.subject === "VaultAccount.bump")).toBe(true);

    const missingErr = structuredClone(validCodamaIdl());
    (missingErr.program.errors as unknown[]).pop();
    expect(validateCodamaParity(model.ir, missingErr).some((i) => i.code === "error-missing" && i.subject === "VaultError::Unauthorized")).toBe(true);

    const staleSdk = validateCodamaParity(model.ir, validCodamaIdl(), { sdkHash: "0000deadbeef" });
    expect(staleSdk.some((i) => i.code === "sdk-stale")).toBe(true);

    const sdkDir = makeTempDir("vs-solana-sdk-");
    fs.writeFileSync(path.join(sdkDir, ".vibestack-idl-hash"), computeIdlHash(validCodamaIdl()), "utf8");
    expect(validateCodamaParity(model.ir, validCodamaIdl(), { sdkDir })).toEqual([]);

    const { model: unbounded } = await compileSpecMd("unbounded", UNBOUNDED_SOLANA_SPEC);
    const unboundedIdl: CodamaRootNode = {
      kind: "rootNode",
      program: {
        kind: "programNode",
        name: "unbounded",
        instructions: [
          {
            kind: "instructionNode",
            name: "increment",
            accounts: [{ kind: "instructionAccountNode", name: "authority", isSigner: true, isWritable: true }],
            arguments: [{ kind: "instructionArgumentNode", name: "delta", type: { kind: "numberTypeNode", format: "u64" } }],
          },
        ],
        accounts: [
          {
            kind: "accountNode",
            name: "State",
            data: {
              kind: "structTypeNode",
              fields: [{ kind: "structFieldTypeNode", name: "counter", type: { kind: "numberTypeNode", format: "u64" } }],
            },
          },
        ],
        definedTypes: [],
        errors: [],
      },
    };
    const unboundedIssues = validateCodamaParity(unbounded.ir, unboundedIdl);
    expect(unboundedIssues.some((i) => i.code === "arg-unbounded-int")).toBe(true);
    expect(unboundedIssues.some((i) => i.code === "account-unbounded-int")).toBe(true);
  });

  it.concurrent("emits spec metadata and exposes TargetBackend metadata, typecheck parity gate, and hooks", async () => {
    const { specs, models } = await compileSpecMd("vault", SOLANA_VAULT_SPEC);
    const root = makeTempDir("vs-solana-owner-");
    const ownerDir = path.join(root, "programs", "vault");
    fs.mkdirSync(path.join(ownerDir, "gen"), { recursive: true });
    fs.writeFileSync(path.join(ownerDir, "codama.json"), JSON.stringify({ idl: "idl.json" }), "utf8");

    const owner = makeSolanaOwnerConfig();
    const emitted = await solanaTarget.emitOwner({
      root,
      ownerDir,
      namespace: "vault",
      owner,
      specs,
      models,
      needed: ["vault", "num"],
    });
    const emittedPaths = emitted.files.map((f) => f.path).sort();
    expect(emittedPaths).toEqual([
      "Cargo.toml",
      "src/_conformance.rs",
      "src/_machine.rs",
      "src/lib.rs",
      "src/num.rs",
      "src/vault.rs",
      "src/vault_conformance.rs",
      "src/vault_spec.rs",
      "src/vault_strategies.rs",
      "tests/solana_properties.rs",
      "tests/solana_replay.rs",
      "vault_spec_meta.json",
    ]);
    writeEmittedFiles(path.join(ownerDir, "gen"), emitted.files);
    const metaEntry = emitted.files.find((f) => f.path === "vault_spec_meta.json")!;
    const specWrapper = emitted.files.find((f) => f.path === "src/vault_spec.rs")!;
    expect(specWrapper.content).toContain("pub enum SpecError");
    expect(specWrapper.content).toContain("pub trait SpecProgram");
    expect(specWrapper.content).toContain("pub struct ReferenceSpecProgram");
    expect(specWrapper.content).toContain("= 6000");

    const parsedMeta = JSON.parse(metaEntry.content) as { instructions: { name: string; hasSigner: boolean }[] };
    expect(parsedMeta.instructions.map((i) => [i.name, i.hasSigner])).toEqual([
      ["deposit", true],
      ["withdraw", true],
    ]);

    const brokenIdl = structuredClone(validCodamaIdl());
    (brokenIdl.program.instructions[0].accounts[1] as { isSigner?: boolean }).isSigner = false;
    fs.writeFileSync(path.join(ownerDir, "idl.json"), JSON.stringify(brokenIdl), "utf8");

    const tcFail = await solanaTarget.typecheck({
      root,
      ownerDir,
      dirPrefix: "programs/vault",
      owner,
      memory: makeMemory(root),
    });
    expect(tcFail?.ok).toBe(false);
    expect(tcFail?.detail).toContain("signer-missing");

    const badWidthIdl = structuredClone(validCodamaIdl());
    (badWidthIdl.program.instructions[0].arguments[0].type as { format?: string }).format = "u128";
    fs.writeFileSync(path.join(ownerDir, "idl.json"), JSON.stringify(badWidthIdl), "utf8");
    const tcWidthFail = await solanaTarget.typecheck({
      root,
      ownerDir,
      dirPrefix: "programs/vault",
      owner,
      memory: makeMemory(root),
    });
    expect(tcWidthFail?.ok).toBe(false);
    expect(tcWidthFail?.detail).toContain("arg-type-mismatch");

    const badAccIdl = structuredClone(validCodamaIdl());
    (badAccIdl.program.accounts[0].data.fields as unknown[]).pop();
    fs.writeFileSync(path.join(ownerDir, "idl.json"), JSON.stringify(badAccIdl), "utf8");
    const tcAccFail = await solanaTarget.typecheck({
      root,
      ownerDir,
      dirPrefix: "programs/vault",
      owner,
      memory: makeMemory(root),
    });
    expect(tcAccFail?.ok).toBe(false);
    expect(tcAccFail?.detail).toContain("account-field-missing");

    fs.writeFileSync(path.join(ownerDir, "idl.json"), JSON.stringify(validCodamaIdl()), "utf8");
    fs.mkdirSync(path.join(ownerDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(ownerDir, "src", "lib.rs"), "pub fn bad() { unsafe {} }\n", "utf8");
    const tcPolicyFail = await solanaTarget.typecheck({
      root,
      ownerDir,
      dirPrefix: "programs/vault",
      owner,
      memory: makeMemory(root),
    });
    expect(tcPolicyFail?.ok).toBe(false);
    expect(tcPolicyFail?.detail).toContain("rust/unsafe");

    fs.writeFileSync(path.join(ownerDir, "src", "lib.rs"), "#![forbid(unsafe_code)]\npub fn ok() -> u64 { 1 }\n", "utf8");
    const tcPass = await solanaTarget.typecheck({
      root,
      ownerDir,
      dirPrefix: "programs/vault",
      owner,
      memory: makeMemory(root),
    });
    expect(tcPass?.ok, tcPass?.detail).toBe(true);

    expect(solanaTarget.id).toBe("solana");
    expect(solanaTarget.mode).toBe("contract-conformance");
    expect(solanaTarget.extensions).toEqual([".rs"]);
    expect(solanaTarget.manifestFiles).toEqual(["Anchor.toml", "Cargo.toml", "codama.json"]);
    expect(solanaTarget.lockFiles).toEqual(["Cargo.lock"]);
    expect(solanaTarget.ignoreDirs).toEqual(["target", ".anchor", "test-ledger"]);
    expect(solanaTarget.isTestFile?.("tests/mollusk.rs")).toBe(true);
    expect(solanaTarget.isTestFile?.("src/lib.rs")).toBe(false);

    const fp = await solanaTarget.fingerprint(ownerDir);
    expect(fp.id).toBe("solana");
    expect(solanaTarget.fastStamps?.(root, ownerDir).length).toBeGreaterThan(0);
    expect(solanaTarget.inputFingerprint?.(ownerDir, "types", "normal")).toBeTruthy();
  });

  it.skipIf(!rust || !hasCargo("clippy") || !hasCargo("fmt"))("enforces single-pass strict clippy, cargo fmt --check, and nightly Trident verification on Solana owners", async () => {
    const root = makeTempDir("vs-solana-strict-");
    const ownerDir = path.join(root, "programs", "vault");
    fs.mkdirSync(path.join(ownerDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(ownerDir, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(ownerDir, "Cargo.toml"),
      '[package]\nname = "sol-vault"\nversion = "0.1.0"\nedition = "2021"\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(ownerDir, "src", "lib.rs"),
      "#![forbid(unsafe_code)]\n\npub fn add(a: u64, b: u64) -> Option<u64> {\n    a.checked_add(b)\n}\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(ownerDir, "tests", "unit.rs"),
      "#[test]\nfn allows_unwrap_in_tests() {\n    assert_eq!(sol_vault::add(1, 2).unwrap(), 3);\n}\n",
      "utf8",
    );

    const owner = makeSolanaOwnerConfig();
    const tcOk = await solanaTarget.typecheck({
      root,
      ownerDir,
      dirPrefix: "programs/vault",
      owner,
      memory: makeMemory(root),
    });
    expect(tcOk?.ok, tcOk?.detail).toBe(true);

    // Strict clippy denies unwrap_used in src/lib.rs
    fs.writeFileSync(
      path.join(ownerDir, "src", "lib.rs"),
      "#![forbid(unsafe_code)]\n\npub fn bad(a: u64, b: u64) -> u64 {\n    a.checked_add(b).unwrap()\n}\n",
      "utf8",
    );
    const tcStrictFail = await solanaTarget.typecheck({
      root,
      ownerDir,
      dirPrefix: "programs/vault",
      owner,
      memory: makeMemory(root),
    });
    expect(tcStrictFail?.ok).toBe(false);
    expect(tcStrictFail?.detail).toContain("unwrap_used");

    // cargo fmt --check catches unformatted Rust
    fs.writeFileSync(
      path.join(ownerDir, "src", "lib.rs"),
      "#![forbid(unsafe_code)]\npub fn add(a:u64,b:u64)->Option<u64>{a.checked_add(b)}\n",
      "utf8",
    );
    const tcFmtFail = await solanaTarget.typecheck({
      root,
      ownerDir,
      dirPrefix: "programs/vault",
      owner,
      memory: makeMemory(root),
    });
    expect(tcFmtFail?.ok).toBe(false);
    expect(tcFmtFail?.summary).toContain("cargo fmt");

    // Nightly Trident verification via req.mode === "nightly"
    fs.writeFileSync(path.join(ownerDir, "Trident.toml"), "[fuzz]\n", "utf8");
    const fakeBin = path.join(root, "fake-bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    const tridentLog = path.join(root, "trident-args.txt");
    fs.writeFileSync(
      path.join(fakeBin, "trident"),
      `#!/bin/sh\nprintf '%s' "$*" > "${tridentLog}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const prevPath = process.env.PATH ?? "";
    const prevNightly = process.env.VIBESTACK_NIGHTLY;
    try {
      process.env.PATH = `${fakeBin}${path.delimiter}${prevPath}`;
      delete process.env.VIBESTACK_NIGHTLY;
      const tridentRes = await solanaTarget.verify?.({
        root,
        ownerDir,
        dirPrefix: "programs/vault",
        owner,
        specs: [],
        models: new Map(),
        memory: makeMemory(root),
        mode: "nightly",
      } as Parameters<NonNullable<typeof solanaTarget.verify>>[0]);
      expect(tridentRes?.ok, tridentRes?.detail).toBe(true);
      expect(fs.readFileSync(tridentLog, "utf8")).toBe("fuzz run");
    } finally {
      process.env.PATH = prevPath;
      if (prevNightly !== undefined) process.env.VIBESTACK_NIGHTLY = prevNightly;
    }
  }, 60_000);

  it.skipIf(!rust)("compiles generated Solana spec crate, runs native replay + proptest, checks Anchor IDL drift, and runs cargo-audit", async () => {
    const { specs, models, model } = await compileSpecMd("vault", SOLANA_VAULT_SPEC);
    const root = makeTempDir("vs-solana-full-");
    const ownerDir = path.join(root, "programs", "vault");
    const owner = makeSolanaOwnerConfig();

    const emitted = await solanaTarget.emitOwner({
      root,
      ownerDir,
      namespace: "solana_vault",
      owner,
      specs,
      models,
      needed: ["vault", "num"],
    });
    writeEmittedFiles(path.join(ownerDir, "gen"), emitted.files);

    const vaultSpec = specs.find((s) => s.name === "vault")!;
    const mem = makeMemory(root);
    const validTraces = [[{ state: { vaults: {}, totalDeposited: "0" } }]];
    const runAuditVerify = (audit?: string) =>
      solanaTarget.verify?.({
        root,
        ownerDir,
        dirPrefix: "programs/vault",
        owner: makeSolanaOwnerConfig({
          stages: {
            types: "anchor",
            tests: "cargo",
            explore: "skip",
            verify: "audit" as ResolvedOwnerConfig["stages"]["verify"],
            ...(audit ? { audit } : {}),
          } as ResolvedOwnerConfig["stages"],
        }),
        specs,
        models,
        memory: makeMemory(root),
      });

    const replay1 = await solanaTarget.replay?.({ root, ownerDir, owner, spec: vaultSpec, model, traces: validTraces, wireRoundtrip: true, memory: mem });
    expect(replay1?.ok, replay1?.detail).toBe(true);
    expect(replay1?.summary).toContain("generated Solana core agrees with Quint");

    const replay2 = await solanaTarget.replay?.({ root, ownerDir, owner, spec: vaultSpec, model, traces: validTraces, wireRoundtrip: true, memory: mem });
    expect(replay2?.ok, replay2?.detail).toBe(true);
    expect(replay2?.summary).toContain("(cached)");

    const badReplay = await solanaTarget.replay?.({
      root,
      ownerDir,
      owner,
      spec: vaultSpec,
      model,
      traces: [[{ state: { vaults: {}, totalDeposited: "999" } }]],
      memory: mem,
    });
    expect(badReplay?.ok).toBe(false);
    expect(badReplay?.summary).toContain("disagreed with Quint");

    const propTests = await solanaTarget.runTests?.({
      root,
      ownerDir,
      dirPrefix: "programs/vault",
      owner,
      specs,
      mode: "normal",
      fresh: true,
      memory: mem,
    });
    expect(propTests?.ok, propTests?.detail).toBe(true);

    const idlJson = JSON.stringify(validAnchor030Idl());
    fs.writeFileSync(path.join(ownerDir, "Anchor.toml"), "[programs.localnet]\nvault = \"11111111111111111111111111111111\"\n", "utf8");
    fs.writeFileSync(path.join(ownerDir, "idl.json"), idlJson, "utf8");
    fs.writeFileSync(
      path.join(ownerDir, "Cargo.toml"),
      '[package]\nname = "pinocchio-vault"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\npinocchio = "0.8"\n',
      "utf8",
    );
    expect(await checkAnchorIdlDrift(ownerDir, root)).toBeUndefined();

    fs.writeFileSync(
      path.join(ownerDir, "Cargo.toml"),
      '[package]\nname = "anchor-vault"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nanchor-lang = "0.31"\n',
      "utf8",
    );
    const fakeBin = path.join(root, "fake-anchor-audit");
    fs.mkdirSync(fakeBin, { recursive: true });
    const mockIdlSource = path.join(root, "mock-built-idl.json");
    fs.writeFileSync(mockIdlSource, idlJson, "utf8");
    fs.writeFileSync(
      path.join(fakeBin, "anchor"),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "anchor-cli 0.32.1"; exit 0; fi\nif [ "$1" = "idl" ] && [ "$2" = "build" ] && [ "$3" = "--out" ]; then cp "${mockIdlSource}" "$4"; exit 0; fi\nexit 1\n`,
      { mode: 0o755 },
    );
    const auditOutputFile = path.join(root, "mock-audit.json");
    fs.writeFileSync(auditOutputFile, JSON.stringify({ vulnerabilities: { list: [] } }), "utf8");
    fs.writeFileSync(
      path.join(fakeBin, "cargo-audit"),
      `#!/bin/sh\nif [ "$2" = "--version" ] || [ "$1" = "--version" ]; then echo "cargo-audit 0.22.0"; exit 0; fi\ncat "${auditOutputFile}"\nexit 0\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(ownerDir, "Cargo.lock"), "version = 4\n", "utf8");

    const parsedAudit = parseCargoAuditJson(JSON.stringify({
      vulnerabilities: {
        list: [{ advisory: { id: "RUSTSEC-2025-0001", title: "Demo bug" }, package: { name: "foo", version: "0.1.0" } }],
      },
    }));
    expect(parsedAudit.ok).toBe(false);
    expect(parsedAudit.advisories[0]).toContain("RUSTSEC-2025-0001");

    const prevPath = process.env.PATH ?? "";
    try {
      process.env.PATH = `${fakeBin}${path.delimiter}${prevPath}`;
      const matchDrift = await checkAnchorIdlDrift(ownerDir, root);
      expect(matchDrift?.ok, matchDrift?.detail).toBe(true);

      const driftedIdl = structuredClone(validAnchor030Idl());
      driftedIdl.instructions.push({ name: "drain", accounts: [], args: [] });
      fs.writeFileSync(mockIdlSource, JSON.stringify(driftedIdl), "utf8");
      const failDrift = await checkAnchorIdlDrift(ownerDir, root);
      expect(failDrift?.ok).toBe(false);
      expect(failDrift?.summary).toContain("drift");

      fs.writeFileSync(mockIdlSource, idlJson, "utf8");
      const auditPass = await runAuditVerify();
      expect(auditPass?.ok, auditPass?.detail).toBe(true);
      expect(auditPass?.summary).toContain("cargo-audit");

      fs.writeFileSync(
        auditOutputFile,
        JSON.stringify({
          vulnerabilities: {
            list: [{ advisory: { id: "RUSTSEC-2025-9999", title: "Critical overflow" }, package: { name: "bad", version: "1.0.0" } }],
          },
        }),
        "utf8",
      );
      const auditFail = await runAuditVerify();
      expect(auditFail?.ok).toBe(false);
      expect(auditFail?.detail).toContain("RUSTSEC-2025-9999");
      expect(await runAuditVerify("skip")).toBeUndefined();
    } finally {
      process.env.PATH = prevPath;
    }
  }, 180_000);

  it.concurrent("skips Anchor discriminator args in Codama parity, fails loudly on malformed cargo-audit JSON, and scales proptest cases", async () => {
    const { model } = await compileSpecMd("vault", SOLANA_VAULT_SPEC);
    const idlWithDisc = structuredClone(validCodamaIdl());
    (idlWithDisc.program.instructions[0].arguments as unknown[]).unshift({
      kind: "instructionArgumentNode",
      name: "discriminator",
      type: { kind: "numberTypeNode", format: "u64" },
    });
    expect(validateCodamaParity(model.ir, idlWithDisc)).toEqual([]);

    for (const bad of ["", "{bad", "{}"]) {
      const parsed = parseCargoAuditJson(bad);
      expect(parsed.ok).toBe(false);
      expect(parsed.advisories.length).toBeGreaterThan(0);
    }

    expect(solanaProptestCasesForMode("normal")).toBe(256);
    expect(solanaProptestCasesForMode("nightly")).toBe(2048);

    const sdkDir = makeTempDir("vs-solana-sdk-helper-");
    expect(readRecordedSdkHash(sdkDir)).toBeUndefined();
    fs.writeFileSync(path.join(sdkDir, ".vibestack-idl-hash"), "deadbeef\n", "utf8");
    expect(readRecordedSdkHash(sdkDir)).toBe("deadbeef");
    const stale = checkCodamaSdkHash(validCodamaIdl(), { sdkDir, subject: "idl.json" });
    expect(stale?.code).toBe("sdk-stale");
  });

  it.concurrent("wires sdk-stale in typecheck & verify, guards malformed idl.json, and scopes verify to active owner models", async () => {
    const { specs, models } = await compileSpecMd("vault", SOLANA_VAULT_SPEC);
    const { model: otherModel } = await compileSpecMd("other", UNBOUNDED_SOLANA_SPEC);
    const combinedModels = new Map(models);
    combinedModels.set("other", otherModel);

    const root = makeTempDir("vs-solana-sdk-wiring-");
    const ownerDir = path.join(root, "programs", "vault");
    const sdkDir = path.join(ownerDir, "sdk");
    fs.mkdirSync(path.join(ownerDir, "gen"), { recursive: true });
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.writeFileSync(path.join(ownerDir, "codama.json"), JSON.stringify({ idl: "idl.json", sdkDir: "sdk" }), "utf8");
    const idl = validCodamaIdl();
    fs.writeFileSync(path.join(ownerDir, "idl.json"), JSON.stringify(idl), "utf8");
    fs.writeFileSync(path.join(sdkDir, ".vibestack-idl-hash"), "0000stale\n", "utf8");

    const owner = makeSolanaOwnerConfig();
    const emitted = await solanaTarget.emitOwner({
      root,
      ownerDir,
      namespace: "vault",
      owner,
      specs,
      models,
      needed: ["vault", "num"],
    });
    writeEmittedFiles(path.join(ownerDir, "gen"), emitted.files);

    const tcStale = await solanaTarget.typecheck({
      root,
      ownerDir,
      dirPrefix: "programs/vault",
      owner,
      memory: makeMemory(root),
    });
    expect(tcStale?.ok).toBe(false);
    expect(tcStale?.detail).toContain("sdk-stale");

    const skipVerifyOwner = makeSolanaOwnerConfig({
      stages: { types: "anchor", tests: "cargo", explore: "skip", verify: "none", audit: "skip" },
    });
    const runVerify = (cfg = skipVerifyOwner) => solanaTarget.verify?.({
      root,
      ownerDir,
      dirPrefix: "programs/vault",
      owner: cfg,
      specs,
      models: combinedModels,
      memory: makeMemory(root),
    });

    const verifyStale = await runVerify();
    expect(verifyStale?.ok).toBe(false);
    expect(verifyStale?.detail).toContain("sdk-stale");

    fs.writeFileSync(path.join(sdkDir, ".vibestack-idl-hash"), computeIdlHash(idl), "utf8");
    expect(await runVerify()).toBeUndefined();

    fs.writeFileSync(path.join(ownerDir, "idl.json"), "{invalid json", "utf8");
    const verifyBadJson = await runVerify(owner);
    expect(verifyBadJson?.ok).toBe(false);
    expect(verifyBadJson?.detail).toContain("[invalid-idl]");
  });

  it.skipIf(!rust)("runs Trident and cargo-audit alongside verify: kani without early-return skip", async () => {
    const root = makeTempDir("vs-solana-kani-combo-");
    const ownerDir = path.join(root, "programs", "vault");
    fs.mkdirSync(ownerDir, { recursive: true });
    fs.writeFileSync(path.join(ownerDir, "Cargo.toml"), '[package]\nname = "sol-kani"\nversion = "0.1.0"\nedition = "2021"\n', "utf8");
    fs.writeFileSync(path.join(ownerDir, "Cargo.lock"), "version = 4\n", "utf8");
    fs.writeFileSync(path.join(ownerDir, "Trident.toml"), "[fuzz]\n", "utf8");

    const fakeBin = path.join(root, "fake-kani-combo");
    fs.mkdirSync(fakeBin, { recursive: true });
    const tridentLog = path.join(root, "trident-ran.txt");
    fs.writeFileSync(
      path.join(fakeBin, "cargo-kani"),
      '#!/bin/sh\nif [ "$1" = "--version" ] || [ "$2" = "--version" ]; then echo "kani 0.56.0"; exit 0; fi\necho "Complete - 1 successfully verified harnesses, 0 failures, 1 total."\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(fakeBin, "trident"),
      `#!/bin/sh\nprintf '%s' "$*" > "${tridentLog}"\nexit 0\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(fakeBin, "cargo-audit"),
      '#!/bin/sh\nif [ "$1" = "--version" ] || [ "$2" = "--version" ]; then echo "cargo-audit 0.22.0"; exit 0; fi\necho \'{"vulnerabilities":{"list":[{"advisory":{"id":"RUSTSEC-2025-4242","title":"Combo bug"},"package":{"name":"demo","version":"0.1.0"}}]}}\'\nexit 0\n',
      { mode: 0o755 },
    );

    const prevPath = process.env.PATH ?? "";
    try {
      process.env.PATH = `${fakeBin}${path.delimiter}${prevPath}`;
      const res = await solanaTarget.verify?.({
        root,
        ownerDir,
        dirPrefix: "programs/vault",
        owner: makeSolanaOwnerConfig({
          stages: { types: "anchor", tests: "cargo", explore: "skip", verify: "kani", audit: "auto" },
        }),
        specs: [],
        models: new Map(),
        memory: makeMemory(root),
        mode: "nightly",
      } as Parameters<NonNullable<typeof solanaTarget.verify>>[0]);
      expect(fs.readFileSync(tridentLog, "utf8")).toBe("fuzz run");
      expect(res?.ok).toBe(false);
      expect(res?.detail).toContain("RUSTSEC-2025-4242");
    } finally {
      process.env.PATH = prevPath;
    }
  });
});
