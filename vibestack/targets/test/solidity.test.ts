import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ResolvedOwnerConfig } from "../../config.ts";
import type { Model } from "../../gen.ts";
import { emitSolidityModule } from "../../gen/solidity.ts";
import type { Spec } from "../../parse.ts";
import {
  checkWagmiAbiSync,
  forgeTestArgsForMode,
  parseAderynJson,
  parseForgeTestJson,
  parseHalmosOutput,
  parseSlitherJson,
  runSolidityStaticAudit,
  solidityTarget,
} from "../solidity.ts";
import {
  HAS_FORGE,
  compileSpecMarkdown,
  createTempTracker,
  fixtureCitation,
  makeTestMemory,
  makeTestOwnerConfig,
} from "./_helpers.ts";

const temps = createTempTracker();
const makeTempDir = temps.makeTempDir;

afterAll(() => temps.cleanup());

function makeSolidityOwnerConfig(overrides: Partial<ResolvedOwnerConfig> = {}): ResolvedOwnerConfig {
  return makeTestOwnerConfig("solidity", "forge", "forge", {
    area: "protocol",
    dir: "contracts",
    runtime: "effect",
    ...overrides,
  });
}

const makeMemory = makeTestMemory;

function compileSpecMd(specName: string, specMd: string, relFile = `spec/${specName}.md`): Promise<{ specs: Spec[]; models: Map<string, Model>; model: Model }> {
  return compileSpecMarkdown(makeTempDir, specName, specMd, "vs-sol", relFile);
}

const VAULT_SPEC_MD = `# Vault Protocol

## Types

### Vault types

\`\`\`quint
import num.* from "./num"

type Address = str
type Bytes32 = { digest: str }
type Bytes = List[U8]
type U32 = int
type U8 = int

type VaultMode = Active | Paused

type Position = Empty | Locked({ amount: U256, unlockAt: U64 })

type OutEvent =
  | Deposited({ owner: Address, amount: U256, refId: Bytes32 })
  | Withdrawn({ owner: Address, amount: U256 })

type State = {
  mode: VaultMode,
  totalAssets: U256,
  netFlow: I128,
  feeBps: U32,
  decimals: U8,
  balances: Address -> U256,
  position: Position
}

type StepOut = { state: State, out: List[OutEvent] }
\`\`\`

## Initial state

### Vault starts active and empty

\`\`\`quint
pure val refIdValues: Set[Bytes32] = Set({ digest: "0x01" })
pure val memoValues: Set[Bytes] = Set(List())

pure val initial: State = {
  mode: Active,
  totalAssets: 0,
  netFlow: 0,
  feeBps: 25,
  decimals: 18,
  balances: Map(),
  position: Empty
}
\`\`\`

## Transitions

### Deposit funds

\`\`\`quint
pure def canDeposit(s: State, amount: U256, by: Address): bool =
  s.mode == Active and amount > 0 and by != ""

pure def deposit(s: State, amount: U256, refId: Bytes32, memo: Bytes, by: Address): StepOut = {
  val prior = if (s.balances.keys().contains(by)) s.balances.get(by) else 0
  {
    state: {
      ...s,
      totalAssets: s.totalAssets + amount,
      netFlow: s.netFlow + amount,
      balances: s.balances.put(by, prior + amount)
    },
    out: List(Deposited({ owner: by, amount: amount, refId: refId }))
  }
}
\`\`\`

### Withdraw funds

\`\`\`quint
pure def canWithdraw(s: State, amount: U256, by: Address): bool =
  s.mode == Active and amount > 0 and s.balances.keys().contains(by) and s.balances.get(by) >= amount

pure def withdraw(s: State, amount: U256, by: Address): StepOut = {
  val prior = s.balances.get(by)
  {
    state: {
      ...s,
      totalAssets: s.totalAssets - amount,
      netFlow: s.netFlow - amount,
      balances: s.balances.put(by, prior - amount)
    },
    out: List(Withdrawn({ owner: by, amount: amount }))
  }
}
\`\`\`

## Rules

### Total assets remain non-negative

\`\`\`quint
pure def alwaysNonNegativeAssets(s: State): bool = s.totalAssets >= 0
\`\`\`
`;

const UNBOUNDED_STATE_SPEC_MD = `# Bad Vault

## Types

### State with raw int

\`\`\`quint
type State = { balance: int }
\`\`\`

## Initial state

### Initial

\`\`\`quint
pure val initial: State = { balance: 0 }
\`\`\`

## Transitions

### Bump

\`\`\`quint
pure def bump(s: State): State = { balance: s.balance + 1 }
\`\`\`
`;

const UNBOUNDED_PARAM_SPEC_MD = `# Bad Param

## Types

### Bounded state

\`\`\`quint
import num.* from "./num"

type State = { balance: U256 }
\`\`\`

## Initial state

### Initial

\`\`\`quint
pure val initial: State = { balance: 0 }
\`\`\`

## Transitions

### Add raw int

\`\`\`quint
pure def add(s: State, delta: int): State = { balance: s.balance + delta }
\`\`\`
`;

const FORGE_STD_TEST_STUB = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface Vm {
    function exists(string calldata path) external view returns (bool);
    function readFile(string calldata path) external view returns (string memory);
    function parseJson(string calldata json, string calldata key) external pure returns (bytes memory);
    function prank(address msgSender) external;
    function warp(uint256 newTimestamp) external;
}

abstract contract Test {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
}
`;

const VAULT_IMPL_SOL = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IVault} from "./gen/IVault.sol";

contract Vault is IVault {
    uint256 private constant MAX_SIGNED_AMOUNT = (1 << 127) - 1;
    VaultMode public mode = VaultMode.Active;
    uint256 public totalAssets;
    int128 public netFlow;
    uint32 public feeBps = 25;
    uint8 public decimals = 18;
    mapping(address => uint256) public balances;
    address[] private holders;
    mapping(address => bool) private seen;

    function deposit(uint256 amount, bytes32 refId, bytes calldata) external override {
        if (mode != VaultMode.Active || amount == 0) revert CanDeposit(amount, msg.sender);
        require(amount <= MAX_SIGNED_AMOUNT, "amount overflow");
        if (!seen[msg.sender]) {
            seen[msg.sender] = true;
            holders.push(msg.sender);
        }
        balances[msg.sender] += amount;
        totalAssets += amount;
        // forge-lint: disable-next-line(unsafe-typecast)
        netFlow += int128(uint128(amount));
        emit Deposited(msg.sender, amount, refId);
    }

    function withdraw(uint256 amount) external override {
        if (mode != VaultMode.Active || amount == 0 || balances[msg.sender] < amount) {
            revert CanWithdraw(amount, msg.sender);
        }
        require(amount <= MAX_SIGNED_AMOUNT, "amount overflow");
        balances[msg.sender] -= amount;
        totalAssets -= amount;
        // forge-lint: disable-next-line(unsafe-typecast)
        netFlow -= int128(uint128(amount));
        emit Withdrawn(msg.sender, amount);
    }

    function stateSnapshot() external view override returns (StateSnapshot memory) {
        BalancesEntry[] memory entries = new BalancesEntry[](holders.length);
        for (uint256 i = 0; i < holders.length; i++) {
            entries[i] = BalancesEntry({key: holders[i], value: balances[holders[i]]});
        }
        return StateSnapshot({
            mode: mode,
            totalAssets: totalAssets,
            netFlow: netFlow,
            feeBps: feeBps,
            decimals: decimals,
            balances: entries,
            position: Position({tag: PositionTag.Empty, locked: Position_Locked({amount: 0, unlockAt: 0})})
        });
    }
}
`;

const VAULT_TEST_SOL = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IVault} from "../src/gen/IVault.sol";
import {Vault} from "../src/Vault.sol";
import {VaultConformanceBase} from "./gen/VaultConformanceBase.t.sol";

contract VaultTest is VaultConformanceBase {
    function deployTarget() internal override returns (IVault) {
        return new Vault();
    }

    function encodeSender(string memory role) internal pure override returns (address) {
        return address(uint160(uint256(keccak256(bytes(role)))));
    }

    function test_depositAndWithdraw() public {
        address alice = encodeSender("alice");
        vm.prank(alice);
        target.deposit(100, bytes32(uint256(1)), "");
        IVault.StateSnapshot memory snap = target.stateSnapshot();
        require(snap.totalAssets == 100, "expected 100");
        invariant_alwaysNonNegativeAssets();
    }
}
`;

function writeFoundryVaultProject(
  contractsDir: string,
  emittedFiles: readonly { readonly path: string; readonly content: string }[],
  fsPermissionsLine: string,
): void {
  fs.mkdirSync(path.join(contractsDir, "lib", "forge-std", "src"), { recursive: true });
  fs.writeFileSync(
    path.join(contractsDir, "foundry.toml"),
    [
      "[profile.default]",
      'src = "src"',
      'test = "test"',
      'script = "script"',
      'out = "out"',
      'libs = ["lib"]',
      'remappings = ["forge-std/=lib/forge-std/src/"]',
      fsPermissionsLine,
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(path.join(contractsDir, "lib", "forge-std", "src", "Test.sol"), FORGE_STD_TEST_STUB, "utf8");
  for (const file of emittedFiles) {
    const dest = path.join(contractsDir, file.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.content, "utf8");
  }
  fs.writeFileSync(path.join(contractsDir, "src", "Vault.sol"), VAULT_IMPL_SOL, "utf8");
  fs.writeFileSync(path.join(contractsDir, "test", "Vault.t.sol"), VAULT_TEST_SOL, "utf8");
}

async function prepareVaultFoundryFixture(
  prefix: string,
  fsPermissionsLine: string,
): Promise<{
  readonly root: string;
  readonly contractsDir: string;
  readonly specs: Spec[];
  readonly models: Map<string, Model>;
  readonly model: Model;
  readonly emittedFiles: readonly { readonly path: string; readonly content: string }[];
  readonly owner: ResolvedOwnerConfig;
  readonly mem: ReturnType<typeof makeMemory>;
}> {
  const { specs, models, model } = await compileSpecMd("vault", VAULT_SPEC_MD);
  const root = makeTempDir(prefix);
  const contractsDir = path.join(root, "contracts");
  const owner = makeSolidityOwnerConfig();
  const emitted = await solidityTarget.emitOwner({
    root,
    ownerDir: contractsDir,
    namespace: "vault",
    owner,
    specs,
    models,
    needed: ["vault", "num"],
  });
  writeFoundryVaultProject(contractsDir, emitted.files, fsPermissionsLine);
  return { root, contractsDir, specs, models, model, emittedFiles: emitted.files, owner, mem: makeMemory(root) };
}

function runFoundryVaultTests(
  fx: { root: string; contractsDir: string; owner: ResolvedOwnerConfig; specs: Spec[]; mem: ReturnType<typeof makeMemory> },
) {
  return solidityTarget.runTests?.({
    root: fx.root,
    ownerDir: fx.contractsDir,
    dirPrefix: "contracts",
    owner: fx.owner,
    specs: fx.specs,
    mode: "normal",
    fresh: true,
    memory: fx.mem,
  });
}

function makeMinimalFoundryProject(prefix: string): { root: string; contractsDir: string } {
  const root = makeTempDir(prefix);
  const contractsDir = path.join(root, "contracts");
  fs.mkdirSync(path.join(contractsDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(contractsDir, "test"), { recursive: true });
  fs.writeFileSync(path.join(contractsDir, "foundry.toml"), '[profile.default]\nsrc = "src"\ntest = "test"\nout = "out"\n', "utf8");
  return { root, contractsDir };
}

describe("Mode-2 EVM/Solidity emitter and TargetBackend", () => {
  it.concurrent("emits I<Name>.sol and <Name>ConformanceBase.t.sol with bounded types, events, errors, snapshot, and citations", async () => {
    const { specs, models, model } = await compileSpecMd("vault", VAULT_SPEC_MD);
    const emitted = emitSolidityModule(model.ir);

    expect(emitted.interfaceName).toBe("IVault");
    expect(emitted.interfacePath).toBe("src/gen/IVault.sol");
    expect(emitted.conformancePath).toBe("test/gen/VaultConformanceBase.t.sol");

    expect(emitted.interfaceContent).toContain("// SPDX-License-Identifier: MIT");
    expect(emitted.interfaceContent).toContain("pragma solidity ^0.8.28;");
    expect(emitted.interfaceContent).toContain("enum VaultMode { Active, Paused }");
    expect(emitted.interfaceContent).toContain("enum PositionTag { Empty, Locked }");
    expect(emitted.interfaceContent).toContain("struct Position_Locked {");
    expect(emitted.interfaceContent).toContain("uint256 amount;");
    expect(emitted.interfaceContent).toContain("uint64 unlockAt;");
    expect(emitted.interfaceContent).toContain("event Deposited(address indexed owner, uint256 amount, bytes32 indexed refId);");
    expect(emitted.interfaceContent).toContain("event Withdrawn(address indexed owner, uint256 amount);");
    expect(emitted.interfaceContent).toContain("error CanDeposit(uint256 amount, address sender);");
    expect(emitted.interfaceContent).toContain("error CanWithdraw(uint256 amount, address sender);");
    expect(emitted.interfaceContent).toContain("struct StateSnapshot {");
    expect(emitted.interfaceContent).toContain("int128 netFlow;");
    expect(emitted.interfaceContent).toContain("uint32 feeBps;");
    expect(emitted.interfaceContent).toContain("uint8 decimals;");
    expect(emitted.interfaceContent).toContain("BalancesEntry[] balances;");
    expect(emitted.interfaceContent).toContain("function deposit(uint256 amount, bytes32 refId, bytes calldata memo) external;");
    expect(emitted.interfaceContent).toContain("function withdraw(uint256 amount) external;");
    expect(emitted.interfaceContent).toContain("function stateSnapshot() external view returns (StateSnapshot memory);");

    expect(emitted.conformanceContent).toContain("abstract contract VaultConformanceBase is Test");
    expect(emitted.conformanceContent).toContain("function deployTarget() internal virtual returns (IVault);");
    expect(emitted.conformanceContent).toContain("function encodeSender(string memory role) internal virtual returns (address);");
    expect(emitted.conformanceContent).toContain("function test_replaySavedCounterexamples() public virtual");
    expect(emitted.conformanceContent).toContain("function _replayCounterexampleTrace(string memory traceJson)");
    expect(emitted.conformanceContent).toContain(".trace[");
    expect(emitted.conformanceContent).toContain("latest.json");
    expect(emitted.conformanceContent).toContain("vm.readFile");
    expect(emitted.conformanceContent).toContain("vm.parseJson");
    expect(emitted.conformanceContent).toContain("vm.prank");
    expect(emitted.conformanceContent).toContain(fixtureCitation("spec/vault.md", "Rules / Total assets remain non-negative"));
    expect(emitted.conformanceContent).toContain("function invariant_alwaysNonNegativeAssets() public view virtual");
    expect(emitted.conformanceContent).toContain('require((snap.totalAssets >= 0), "alwaysNonNegativeAssets violated");');

    const ownerOut = await solidityTarget.emitOwner({
      root: "/tmp/repo",
      ownerDir: "/tmp/repo/contracts",
      namespace: "vault",
      owner: makeSolidityOwnerConfig(),
      specs,
      models,
      needed: ["vault", "num"],
    });
    expect(ownerOut.files.map((f) => [f.path, f.ownerRoot])).toEqual([
      ["src/gen/IVault.sol", true],
      ["test/gen/VaultConformanceBase.t.sol", true],
      ["test/gen/VaultReplay.t.sol", true],
    ]);
    expect(emitted.replayPath).toBe("test/gen/VaultReplay.t.sol");
    expect(emitted.replayContent).toContain('VM.envOr("VIBESTACK_REPLAY_JSON", "")');
    expect(emitted.replayContent).not.toContain("forge-std/Test.sol");
  });

  it.concurrent("hard-refuses raw unbounded Quint int in state structs and transition parameters", async () => {
    const { model: badState } = await compileSpecMd("badState", UNBOUNDED_STATE_SPEC_MD);
    expect(() => emitSolidityModule(badState.ir)).toThrow(/State\.balance.*std\/num\.md/);

    const { model: badParam } = await compileSpecMd("badParam", UNBOUNDED_PARAM_SPEC_MD);
    expect(() => emitSolidityModule(badParam.ir)).toThrow(/transition add parameter delta.*std\/num\.md/);
  });

  it.skipIf(!HAS_FORGE)("compiles emitted IVault.sol + ConformanceBase + implementing Vault contract with real forge build and forge test", async () => {
    const fx = await prepareVaultFoundryFixture("vs-sol-forge-", 'fs_permissions = [{ access = "read", path = "./test/counterexamples" }]');
    const tc = await solidityTarget.typecheck({
      root: fx.root,
      ownerDir: fx.contractsDir,
      dirPrefix: "contracts",
      owner: fx.owner,
      memory: fx.mem,
    });
    expect(tc?.ok, tc?.detail).toBe(true);
    expect(fs.existsSync(path.join(fx.contractsDir, "out", "Vault.sol", "Vault.abi.json"))).toBe(true);

    const tests = await runFoundryVaultTests(fx);
    expect(tests?.ok, tests?.detail).toBe(true);
    expect(tests?.summary).toContain("passed");
  }, 120_000);

  it.skipIf(!HAS_FORGE)("detects wagmi ABI drift and parses forge test + Halmos output", async () => {
    const root = makeTempDir("vs-sol-wagmi-");
    const contractsDir = path.join(root, "contracts");
    const webDir = path.join(root, "apps", "web");
    fs.mkdirSync(path.join(contractsDir, "out", "Vault.sol"), { recursive: true });
    fs.mkdirSync(path.join(webDir, "src", "gen"), { recursive: true });

    fs.writeFileSync(
      path.join(contractsDir, "out", "Vault.sol", "Vault.abi.json"),
      JSON.stringify([
        { type: "function", name: "deposit", inputs: [{ type: "uint256" }] },
        { type: "event", name: "Deposited", inputs: [{ type: "address" }] },
      ]),
      "utf8",
    );
    fs.writeFileSync(
      path.join(webDir, "wagmi.config.ts"),
      `export default { out: "src/gen/wagmi.ts" };\n`,
      "utf8",
    );

    const missing = checkWagmiAbiSync(root, contractsDir);
    expect(missing.checked).toBe(true);
    expect(missing.ok).toBe(false);
    expect(missing.message).toContain("wagmi generate");

    fs.writeFileSync(
      path.join(webDir, "src", "gen", "wagmi.ts"),
      `export const vaultAbi = [{ type: "function", name: "deposit" }] as const;\n`,
      "utf8",
    );
    const drifted = checkWagmiAbiSync(root, contractsDir);
    expect(drifted.ok).toBe(false);
    expect(drifted.message).toContain("Deposited");

    fs.writeFileSync(
      path.join(webDir, "src", "gen", "wagmi.ts"),
      `export const vaultAbi = [{ type: "function", name: "deposit", inputs: [{ type: "uint128" }] }, { type: "event", name: "Deposited", inputs: [{ type: "address" }] }] as const;\n`,
      "utf8",
    );
    const paramDrifted = checkWagmiAbiSync(root, contractsDir);
    expect(paramDrifted.ok).toBe(false);
    expect(paramDrifted.message).toContain("function:deposit(uint256)");

    fs.writeFileSync(
      path.join(webDir, "src", "gen", "wagmi.ts"),
      `export const vaultAbi = [{ type: "function", name: "deposit", inputs: [{ type: "uint256" }] }, { type: "event", name: "Deposited", inputs: [{ type: "address" }] }] as const;\n`,
      "utf8",
    );
    expect(checkWagmiAbiSync(root, contractsDir).ok).toBe(true);

    fs.mkdirSync(path.join(contractsDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(contractsDir, "foundry.toml"), '[profile.default]\nsrc = "src"\n', "utf8");
    fs.writeFileSync(
      path.join(contractsDir, "src", "Bad.sol"),
      "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.28;\ncontract Bad { function f() external view returns (address) { return tx.origin; } }\n",
      "utf8",
    );
    const policyFail = await solidityTarget.typecheck({
      root,
      ownerDir: contractsDir,
      dirPrefix: "contracts",
      owner: makeSolidityOwnerConfig(),
      memory: makeMemory(root),
    });
    expect(policyFail?.ok).toBe(false);
    expect(policyFail?.detail).toContain("solidity/tx-origin");

    const parsedForge = parseForgeTestJson(JSON.stringify({
      "test/Vault.t.sol:VaultTest": {
        test_results: {
          "test_ok()": { status: "Success" },
          "test_bad()": { status: "Failure", reason: "assertion failed" },
        },
      },
    }));
    expect(parsedForge.passed).toBe(1);
    expect(parsedForge.failed).toBe(1);
    expect(parsedForge.failures[0]).toContain("assertion failed");

    const parsedHalmos = parseHalmosOutput([
      "[PASS] check_nonNegative(uint256) (paths: 2)",
      "[FAIL] check_conservation(uint256) (paths: 3)",
      "  Counterexample: p_amount = 0x10",
    ].join("\n"));
    expect(parsedHalmos.ok).toBe(false);
    expect(parsedHalmos.passed).toBe(1);
    expect(parsedHalmos.failed).toBe(1);
    expect(parsedHalmos.counterexamples[0]?.test).toBe("check_conservation");
    expect(parsedHalmos.counterexamples[0]?.detail).toContain("Counterexample");

    expect(solidityTarget.id).toBe("solidity");
    expect(solidityTarget.mode).toBe("contract-conformance");
    expect(solidityTarget.extensions).toEqual([".sol"]);
    expect(solidityTarget.manifestFiles).toEqual(["foundry.toml", "remappings.txt"]);
    expect(solidityTarget.lockFiles).toEqual([".gitmodules"]);
    expect(solidityTarget.ignoreDirs).toEqual(["out", "cache", "broadcast", "lib"]);
    expect(solidityTarget.isTestFile?.("test/Vault.t.sol")).toBe(true);
    expect(solidityTarget.isTestFile?.("src/Vault.sol")).toBe(false);

    const fp = await solidityTarget.fingerprint(contractsDir);
    expect(fp.id).toBe("solidity");

    const prevCi = process.env.CI;
    try {
      delete process.env.CI;
      const verifyLocal = await solidityTarget.verify?.({
        root,
        ownerDir: contractsDir,
        dirPrefix: "contracts",
        owner: makeSolidityOwnerConfig({ stages: { types: "forge", tests: "forge", explore: "skip", verify: "halmos" } }),
        specs: [],
        models: new Map(),
        memory: makeMemory(root),
      });
      expect(verifyLocal).toBeDefined();
      if (verifyLocal?.summary.includes("skipped")) {
        expect(verifyLocal.ok).toBe(true);
      }
    } finally {
      if (prevCi !== undefined) process.env.CI = prevCi;
    }
  });

  it.skipIf(!HAS_FORGE)("enforces forge fmt --check, wires verify: kontrol, and honors nightly mode in verify", async () => {
    const { root, contractsDir } = makeMinimalFoundryProject("vs-sol-fmt-kontrol-");
    fs.writeFileSync(
      path.join(contractsDir, "src", "Unformatted.sol"),
      "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.28;\ncontract Unformatted{function x()external pure returns(uint256){return 1;}}\n",
      "utf8",
    );

    const owner = makeSolidityOwnerConfig();
    const fmtFail = await solidityTarget.typecheck({
      root,
      ownerDir: contractsDir,
      dirPrefix: "contracts",
      owner,
      memory: makeMemory(root),
    });
    expect(fmtFail?.ok).toBe(false);
    expect(fmtFail?.summary).toContain("forge fmt");

    const skipLintOwner = makeSolidityOwnerConfig({
      stages: { ...owner.stages, lint: "skip" } as ResolvedOwnerConfig["stages"],
    });
    const fmtSkipped = await solidityTarget.typecheck({
      root,
      ownerDir: contractsDir,
      dirPrefix: "contracts",
      owner: skipLintOwner,
      memory: makeMemory(root),
    });
    expect(fmtSkipped?.ok, fmtSkipped?.detail).toBe(true);

    // Fake kontrol & halmos binaries on PATH to verify kontrol prove + nightly mode
    const fakeBinDir = path.join(root, "fake-bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const kontrolLog = path.join(root, "kontrol-args.txt");
    const halmosLog = path.join(root, "halmos-args.txt");
    fs.writeFileSync(
      path.join(fakeBinDir, "kontrol"),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "kontrol 1.0.0"; exit 0; fi\nprintf '%s' "$*" > "${kontrolLog}"\nexit 0\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(fakeBinDir, "halmos"),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "halmos 0.2.0"; exit 0; fi\nprintf '%s' "$*" > "${halmosLog}"\necho "[PASS] check_ok() (paths: 1)"\nexit 0\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(contractsDir, "test", "Check.halmos.t.sol"),
      "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.28;\ncontract Check {\n    function check_ok() public pure {}\n}\n",
      "utf8",
    );

    const prevPath = process.env.PATH ?? "";
    const prevNightly = process.env.VIBESTACK_NIGHTLY;
    try {
      process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath}`;
      delete process.env.VIBESTACK_NIGHTLY;

      const runNightlyVerify = (verify: "kontrol" | "halmos") => solidityTarget.verify?.({
        root,
        ownerDir: contractsDir,
        dirPrefix: "contracts",
        owner: makeSolidityOwnerConfig({ stages: { types: "forge", tests: "forge", explore: "skip", verify } }),
        specs: [],
        models: new Map(),
        memory: makeMemory(root),
        mode: "nightly",
      } as Parameters<NonNullable<typeof solidityTarget.verify>>[0]);

      const kontrolRes = await runNightlyVerify("kontrol");
      expect(kontrolRes?.ok, kontrolRes?.detail).toBe(true);
      expect(kontrolRes?.summary).toContain("Kontrol");
      expect(fs.readFileSync(kontrolLog, "utf8")).toContain("prove --max-depth 1000");

      const halmosNightly = await runNightlyVerify("halmos");
      expect(halmosNightly?.ok, halmosNightly?.detail).toBe(true);
      expect(fs.readFileSync(halmosLog, "utf8")).toContain("--loop 4");
    } finally {
      process.env.PATH = prevPath;
      if (prevNightly !== undefined) process.env.VIBESTACK_NIGHTLY = prevNightly;
    }
  });

  it.skipIf(!HAS_FORGE)("replays Quint traces natively via Foundry VaultReplay.t.sol, runs deploy script dry-run, and audits with Aderyn/Slither", async () => {
    const fx = await prepareVaultFoundryFixture("vs-sol-replay-audit-", "fs_permissions = []");
    const { root, contractsDir, specs, models, model, emittedFiles, owner, mem } = fx;
    fs.mkdirSync(path.join(contractsDir, "script"), { recursive: true });
    fs.writeFileSync(
      path.join(contractsDir, "script", "Deploy.s.sol"),
      [
        "// SPDX-License-Identifier: MIT",
        "pragma solidity ^0.8.28;",
        "",
        'import {Vault} from "../src/Vault.sol";',
        "",
        "interface IScriptVm {",
        "    function startBroadcast() external;",
        "    function stopBroadcast() external;",
        "}",
        "",
        "contract DeployScript {",
        '    IScriptVm private constant VM = IScriptVm(address(uint160(uint256(keccak256("hevm cheat code")))));',
        "",
        "    function run() external returns (Vault deployed) {",
        "        VM.startBroadcast();",
        "        deployed = new Vault();",
        "        VM.stopBroadcast();",
        "    }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const vaultSpec = specs.find((s) => s.name === "vault")!;
    const runReplay = (traces: Parameters<NonNullable<typeof solidityTarget.replay>>[0]["traces"], wireRoundtrip = false) =>
      solidityTarget.replay?.({ root, ownerDir: contractsDir, owner, spec: vaultSpec, model, traces, wireRoundtrip, memory: mem });
    const runVerify = (verify: string, audit?: string) =>
      solidityTarget.verify?.({
        root,
        ownerDir: contractsDir,
        dirPrefix: "contracts",
        owner: makeSolidityOwnerConfig({
          stages: {
            types: "forge",
            tests: "forge",
            explore: "skip",
            verify: verify as ResolvedOwnerConfig["stages"]["verify"],
            ...(audit ? { audit } : {}),
          } as ResolvedOwnerConfig["stages"],
        }),
        specs,
        models,
        memory: makeMemory(root),
      });

    const tc = await solidityTarget.typecheck({ root, ownerDir: contractsDir, dirPrefix: "contracts", owner, memory: mem });
    expect(tc?.ok, tc?.detail).toBe(true);

    const validTraces = [[
      {
        state: {
          mode: "Active",
          totalAssets: 0n,
          netFlow: 0n,
          feeBps: 25,
          decimals: 18,
          balances: {},
          position: { tag: "Empty" },
        },
      },
      {
        event: { type: "deposit", amount: 100, by: "alice" },
        state: {
          mode: "Active",
          totalAssets: 100n,
          netFlow: 100n,
          feeBps: 25,
          decimals: 18,
          balances: { alice: 100n },
          position: { tag: "Locked", value: { amount: 50n, unlockAt: 1000n } },
        },
      },
      {
        event: { type: "withdraw", amount: 40, by: "alice" },
        state: {
          mode: "Active",
          totalAssets: 60n,
          netFlow: 60n,
          feeBps: 25,
          decimals: 18,
          balances: { alice: 60n },
          position: { tag: "Empty" },
        },
      },
    ]];

    const replay1 = await runReplay(validTraces, true);
    expect(replay1?.ok, replay1?.detail).toBe(true);
    expect(replay1?.summary).toContain("Foundry replay agrees with Quint");

    const replay2 = await runReplay(validTraces, true);
    expect(replay2?.ok, replay2?.detail).toBe(true);
    expect(replay2?.summary).toContain("(cached)");

    const oobReplay = await runReplay([[{
      state: {
        mode: "Active",
        totalAssets: 0n,
        netFlow: 0n,
        feeBps: 25,
        decimals: 300,
        balances: {},
        position: { tag: "Empty" },
      },
    }]]);
    expect(oobReplay?.ok).toBe(false);
    expect(oobReplay?.detail).toContain("U8");

    const unknownEventReplay = await runReplay([[{
      event: { type: "unknownAction" },
      state: {
        mode: "Active",
        totalAssets: 0n,
        netFlow: 0n,
        feeBps: 25,
        decimals: 18,
        balances: {},
        position: { tag: "Empty" },
      },
    }]]);
    expect(unknownEventReplay?.ok).toBe(false);

    writeFoundryVaultProject(
      contractsDir,
      emittedFiles,
      'fs_permissions = [{ access = "read", path = "./test/counterexamples" }, { access = "read", path = "./out" }]',
    );
    const tests = await runFoundryVaultTests(fx);
    expect(tests?.ok, tests?.detail).toBe(true);

    const slitherBad = parseSlitherJson(JSON.stringify({
      results: {
        detectors: [
          { impact: "High", check: "reentrancy-eth", description: "Reentrancy in withdraw" },
          { impact: "Informational", check: "solc-version", description: "Pragma" },
        ],
      },
    }));
    expect(slitherBad.ok).toBe(false);
    expect(slitherBad.findings).toHaveLength(1);
    expect(slitherBad.findings[0]?.check).toBe("reentrancy-eth");

    const aderynBad = parseAderynJson(JSON.stringify({
      high_issues: {
        issues: [{ title: "Arbitrary ETH Send", detector_name: "arbitrary-eth-send", description: "Unprotected send", instances: [{}] }],
      },
    }));
    expect(aderynBad.ok).toBe(false);
    expect(aderynBad.findings).toHaveLength(1);

    const fakeBin = path.join(root, "fake-audit");
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBin, "aderyn"),
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "aderyn 0.6.0"; exit 0; fi',
        'out=""',
        'while [ $# -gt 0 ]; do',
        '  if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi',
        "done",
        'printf \'{"high_issues":{"issues":[]},"low_issues":{"issues":[]}}\' > "$out"',
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(fakeBin, "slither"),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "0.11.3"; exit 0; fi\necho '{"results":{"detectors":[{"impact":"High","check":"reentrancy-eth","description":"reentrancy"}]}}'\nexit 255\n`,
      { mode: 0o755 },
    );
    const prevPath = process.env.PATH ?? "";
    try {
      process.env.PATH = `${prevPath}${path.delimiter}${fakeBin}`;
      const aderynRes = await runVerify("aderyn");
      expect(aderynRes?.ok, aderynRes?.detail).toBe(true);
      expect(aderynRes?.summary).toContain("Aderyn");
      expect(fs.existsSync(path.join(contractsDir, "report.md"))).toBe(false);

      process.env.PATH = `${fakeBin}${path.delimiter}${prevPath}`;
      const slitherFail = await runVerify("slither");
      expect(slitherFail?.ok).toBe(false);
      expect(slitherFail?.detail).toContain("reentrancy-eth");
      expect(await runVerify("slither", "skip")).toBeUndefined();
    } finally {
      process.env.PATH = prevPath;
    }
  }, 120_000);

  it.concurrent("emits revert stubs for untranslated always/step rules and checks translated step rules", async () => {
    const stepSpec = `# Counter Rules

## Types

### Types

\`\`\`quint
import num.* from "./num"

type Address = str
type State = { count: U64, items: List[U64] }
\`\`\`

## Initial state

### Initial

\`\`\`quint
pure val initial: State = { count: 0, items: List() }
\`\`\`

## Transitions

### Increment

\`\`\`quint
pure def inc(s: State, delta: U64, by: Address): State = {
  ...s,
  count: s.count + delta
}
\`\`\`

## Rules

### Count never negative

\`\`\`quint
pure def alwaysNonNegative(s: State): bool = s.count >= 0
\`\`\`

### Items sum non-negative

\`\`\`quint
pure def alwaysItemsSumNonNeg(s: State): bool = s.items.foldl(0, (a, b) => a + b) >= 0
\`\`\`

### Count monotonic

\`\`\`quint
pure def stepMonotonic(before: State, after: State): bool = after.count >= before.count
\`\`\`

### Complex step

\`\`\`quint
pure def stepComplex(before: State, after: State): bool = after.items.foldl(0, (a, b) => a + b) >= before.items.foldl(0, (a, b) => a + b)
\`\`\`
`;
    const { model } = await compileSpecMd("counterRules", stepSpec);
    const emitted = emitSolidityModule(model.ir);
    expect(emitted.conformanceContent).toContain('require((snap.count >= 0), "alwaysNonNegative violated");');
    expect(emitted.conformanceContent).toContain('revert("untranslated invariant alwaysItemsSumNonNeg');
    expect(emitted.conformanceContent).toContain("function check_stepMonotonic(ICounterRules.StateSnapshot memory prevSnap, ICounterRules.StateSnapshot memory snap) public pure virtual");
    expect(emitted.conformanceContent).toContain('require((snap.count >= prevSnap.count), "stepMonotonic violated");');
    expect(emitted.conformanceContent).toContain('revert("untranslated step rule stepComplex');
  });

  it.concurrent("fails loudly on malformed Slither/Aderyn JSON, scales fuzz runs by mode, and enforces Wagmi multi-config + missing out/", () => {
    for (const bad of ["", "{not-json", "{}"]) {
      const s = parseSlitherJson(bad);
      expect(s.ok).toBe(false);
      expect(s.findings[0]?.check).toBe("parse-error");
      const a = parseAderynJson(bad);
      expect(a.ok).toBe(false);
      expect(a.findings[0]?.check).toBe("parse-error");
    }

    expect(forgeTestArgsForMode("normal")).toContain("256");
    expect(forgeTestArgsForMode("nightly")).toContain("2048");

    const root = makeTempDir("vs-sol-wagmi-multi-");
    const contractsDir = path.join(root, "contracts");
    const webDir = path.join(root, "apps", "web");
    fs.mkdirSync(path.join(contractsDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(webDir, "src", "gen"), { recursive: true });
    fs.writeFileSync(path.join(contractsDir, "src", "Vault.sol"), "pragma solidity ^0.8.28; contract Vault {}\n", "utf8");
    fs.writeFileSync(
      path.join(webDir, "wagmi.config.ts"),
      `export default [{ out: "src/gen/a.ts" }, { out: "src/gen/b.ts" }];\n`,
      "utf8",
    );

    const missingOut = checkWagmiAbiSync(root, contractsDir);
    expect(missingOut.checked).toBe(true);
    expect(missingOut.ok).toBe(false);
    expect(missingOut.message).toContain("forge build");

    fs.mkdirSync(path.join(contractsDir, "out", "Vault.sol"), { recursive: true });
    fs.writeFileSync(
      path.join(contractsDir, "out", "Vault.sol", "Vault.abi.json"),
      JSON.stringify([{ type: "function", name: "ping", inputs: [] }]),
      "utf8",
    );
    fs.writeFileSync(
      path.join(webDir, "src", "gen", "a.ts"),
      `export const abi = [{ type: "function", name: "ping", inputs: [] }] as const;\n`,
      "utf8",
    );
    const secondMissing = checkWagmiAbiSync(root, contractsDir);
    expect(secondMissing.ok).toBe(false);
    expect(secondMissing.message).toContain("src/gen/b.ts");

    fs.writeFileSync(
      path.join(webDir, "src", "gen", "b.ts"),
      `export const abi = [{ type: "function", name: "ping", inputs: [] }] as const;\n`,
      "utf8",
    );
    expect(checkWagmiAbiSync(root, contractsDir).ok).toBe(true);
  });

  it.concurrent("does not pass an Aderyn audit from a stale report when the run fails", async () => {
    const root = makeTempDir("vs-sol-aderyn-stale-");
    const contractsDir = path.join(root, "contracts");
    const fakeBin = path.join(root, "fake-bin");
    fs.mkdirSync(path.join(contractsDir, "src"), { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(contractsDir, "foundry.toml"), '[profile.default]\nsrc = "src"\n', "utf8");
    fs.writeFileSync(path.join(contractsDir, "src", "Vault.sol"), "pragma solidity ^0.8.28; contract Vault {}\n", "utf8");
    const writeFakeAderyn = (body: string[]) => fs.writeFileSync(
      path.join(fakeBin, "aderyn"),
      ["#!/bin/sh", 'if [ "$1" = "--version" ]; then echo "aderyn 0.6.0"; exit 0; fi', ...body, ""].join("\n"),
      { mode: 0o755 },
    );
    writeFakeAderyn([
      'out=""',
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi',
      "done",
      'printf \'{"high_issues":{"issues":[]}}\' > "$out"',
      "exit 0",
    ]);
    const req = {
      root,
      ownerDir: contractsDir,
      dirPrefix: "contracts",
      owner: makeSolidityOwnerConfig(),
      specs: [],
      models: new Map(),
      memory: makeMemory(root),
    } as Parameters<typeof runSolidityStaticAudit>[0];
    const prevPath = process.env.PATH ?? "";
    try {
      process.env.PATH = `${fakeBin}${path.delimiter}${prevPath}`;
      const clean = await runSolidityStaticAudit(req, "aderyn");
      expect(clean.ok, clean.detail).toBe(true);
      fs.writeFileSync(path.join(contractsDir, "src", "Vault.sol"), "pragma solidity ^0.8.28; contract Vault { uint256 public x; }\n", "utf8");
      writeFakeAderyn(['echo "compilation failed" >&2', "exit 1"]);
      const failed = await runSolidityStaticAudit({ ...req, memory: makeMemory(root) }, "aderyn");
      expect(failed.ok).toBe(false);
      expect(failed.summary).toContain("Aderyn static audit failed");
    } finally {
      process.env.PATH = prevPath;
    }
  });

  it.skipIf(!HAS_FORGE)("invokes the live user contract in Foundry replay and detects stateSnapshot divergence", async () => {
    const counterSpec = `# Counter

## Types

### Counter types

\`\`\`quint
import num.* from "./num"

type Address = str
type State = { count: U64 }
\`\`\`

## Initial state

### Zero count

\`\`\`quint
pure val initial: State = { count: 0 }
\`\`\`

## Transitions

### Increment

\`\`\`quint
pure def inc(s: State, delta: U64, by: Address): State = { count: s.count + delta }
\`\`\`
`;
    const { specs, models, model } = await compileSpecMd("counter", counterSpec);
    const root = makeTempDir("vs-sol-live-replay-");
    const contractsDir = path.join(root, "contracts");
    const owner = makeSolidityOwnerConfig();
    const emitted = await solidityTarget.emitOwner({
      root,
      ownerDir: contractsDir,
      namespace: "counter",
      owner,
      specs,
      models,
      needed: ["counter", "num"],
    });
    fs.mkdirSync(path.join(contractsDir, "lib", "forge-std", "src"), { recursive: true });
    fs.writeFileSync(
      path.join(contractsDir, "foundry.toml"),
      [
        "[profile.default]",
        'src = "src"',
        'test = "test"',
        'out = "out"',
        'libs = ["lib"]',
        'remappings = ["forge-std/=lib/forge-std/src/"]',
        'fs_permissions = [{ access = "read", path = "./out" }]',
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(path.join(contractsDir, "lib", "forge-std", "src", "Test.sol"), FORGE_STD_TEST_STUB, "utf8");
    for (const file of emitted.files) {
      const dest = path.join(contractsDir, file.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, file.content, "utf8");
    }
    const writeCounterSol = (extra: string) => {
      fs.writeFileSync(
        path.join(contractsDir, "src", "Counter.sol"),
        [
          "// SPDX-License-Identifier: MIT",
          "pragma solidity ^0.8.28;",
          "",
          'import {ICounter} from "./gen/ICounter.sol";',
          "",
          "contract Counter is ICounter {",
          "    uint64 public count;",
          "",
          "    function inc(uint64 delta) external override {",
          `        count += delta${extra};`,
          "    }",
          "",
          "    function stateSnapshot() external view override returns (StateSnapshot memory) {",
          "        return StateSnapshot({count: count});",
          "    }",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
    };
    writeCounterSol("");

    const mem = makeMemory(root);
    const tc1 = await solidityTarget.typecheck({ root, ownerDir: contractsDir, dirPrefix: "contracts", owner, memory: mem });
    expect(tc1?.ok, tc1?.detail).toBe(true);

    const counterSpecObj = specs.find((s) => s.name === "counter")!;
    const traces = [[
      { state: { count: 0 } },
      { event: { type: "inc", delta: 5, by: "alice" }, state: { count: 5 } },
      { event: { type: "inc", delta: 3, by: "bob" }, state: { count: 8 } },
    ]];

    const passRes = await solidityTarget.replay?.({
      root,
      ownerDir: contractsDir,
      owner,
      spec: counterSpecObj,
      model,
      traces,
      wireRoundtrip: true,
      memory: mem,
    });
    expect(passRes?.ok, passRes?.detail).toBe(true);

    writeCounterSol(" + 1");
    const tc2 = await solidityTarget.typecheck({ root, ownerDir: contractsDir, dirPrefix: "contracts", owner, memory: makeMemory(root) });
    expect(tc2?.ok, tc2?.detail).toBe(true);

    const failRes = await solidityTarget.replay?.({
      root,
      ownerDir: contractsDir,
      owner,
      spec: counterSpecObj,
      model,
      traces,
      wireRoundtrip: false,
      memory: makeMemory(root),
    });
    expect(failRes?.ok).toBe(false);
    expect(failRes?.detail).toContain("diverged from Quint");
  }, 120_000);

  it("runs static audit alongside halmos and under verify: none", async () => {
    const { root, contractsDir } = makeMinimalFoundryProject("vs-sol-audit-combo-");
    fs.writeFileSync(
      path.join(contractsDir, "test", "Check.halmos.t.sol"),
      "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.28;\ncontract Check {\n    function check_ok() public pure {}\n}\n",
      "utf8",
    );

    const fakeBin = path.join(root, "fake-combo-bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBin, "halmos"),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "halmos 0.2.0"; exit 0; fi\necho "[PASS] check_ok() (paths: 1)"\nexit 0\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(fakeBin, "aderyn"),
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "aderyn 0.6.0"; exit 0; fi',
        'out=""',
        'while [ $# -gt 0 ]; do',
        '  if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi',
        "done",
        'printf \'{"high_issues":{"issues":[{"title":"Bad","detector_name":"bad-op","description":"bad","instances":[{}]}]}}\' > "$out"',
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    const prevPath = process.env.PATH ?? "";
    try {
      process.env.PATH = `${fakeBin}${path.delimiter}${prevPath}`;
      const combo = await solidityTarget.verify?.({
        root,
        ownerDir: contractsDir,
        dirPrefix: "contracts",
        owner: makeSolidityOwnerConfig({
          stages: { types: "forge", tests: "forge", explore: "skip", verify: "halmos", audit: "auto" },
        }),
        specs: [],
        models: new Map(),
        memory: makeMemory(root),
      });
      expect(combo?.ok).toBe(false);
      expect(combo?.detail).toContain("bad-op");

      const noneWithAudit = await solidityTarget.verify?.({
        root,
        ownerDir: contractsDir,
        dirPrefix: "contracts",
        owner: makeSolidityOwnerConfig({
          stages: { types: "forge", tests: "forge", explore: "skip", verify: "none", audit: "auto" },
        }),
        specs: [],
        models: new Map(),
        memory: makeMemory(root),
      });
      expect(noneWithAudit?.ok).toBe(false);
      expect(noneWithAudit?.detail).toContain("bad-op");
    } finally {
      process.env.PATH = prevPath;
    }
  });
});
