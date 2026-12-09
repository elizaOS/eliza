import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ResolvedOwnerConfig } from "../../config.ts";
import type { Model } from "../../gen.ts";
import type { Spec } from "../../parse.ts";
import {
  computeIdlHash,
  normalizeToCodama,
  validateCodamaParity,
  type CodamaRootNode,
} from "../solana-idl.ts";
import { solanaTarget } from "../solana.ts";
import {
  compileSpecMarkdown,
  createTempTracker,
  makeTestMemory,
  makeTestOwnerConfig,
} from "./_helpers.ts";

const temps = createTempTracker();
const makeTempDir = temps.makeTempDir;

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
  it("passes all 6 structural parity checks for valid Codama v1 and Anchor 0.30+ IDLs", async () => {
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

  it("enforces all 6 failure modes: instruction, width/unbounded int, P0 signer, account fields, errors, SDK hash", async () => {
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

  it("emits spec metadata and exposes TargetBackend metadata, typecheck parity gate, and hooks", async () => {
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
    expect(emitted.files.map((f) => f.path)).toEqual(["vault_spec_meta.json"]);
    const metaFile = path.join(ownerDir, "gen", emitted.files[0].path);
    fs.writeFileSync(metaFile, emitted.files[0].content, "utf8");

    const parsedMeta = JSON.parse(emitted.files[0].content) as { instructions: { name: string; hasSigner: boolean }[] };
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
});
