import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ResolvedOwnerConfig } from "../../config.ts";
import type { Model } from "../../gen.ts";
import { emitSolidityModule } from "../../gen/solidity.ts";
import type { Spec } from "../../parse.ts";
import { checkWagmiAbiSync, parseForgeTestJson, parseHalmosOutput, solidityTarget } from "../solidity.ts";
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

describe("Mode-2 EVM/Solidity emitter and TargetBackend", () => {
  it("emits I<Name>.sol and <Name>ConformanceBase.t.sol with bounded types, events, errors, snapshot, and citations", async () => {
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
    ]);
  });

  it("hard-refuses raw unbounded Quint int in state structs and transition parameters", async () => {
    const { model: badState } = await compileSpecMd("badState", UNBOUNDED_STATE_SPEC_MD);
    expect(() => emitSolidityModule(badState.ir)).toThrow(/State\.balance.*std\/num\.md/);

    const { model: badParam } = await compileSpecMd("badParam", UNBOUNDED_PARAM_SPEC_MD);
    expect(() => emitSolidityModule(badParam.ir)).toThrow(/transition add parameter delta.*std\/num\.md/);
  });

  it.skipIf(!HAS_FORGE)("compiles emitted IVault.sol + ConformanceBase + implementing Vault contract with real forge build and forge test", async () => {
    const { specs, models } = await compileSpecMd("vault", VAULT_SPEC_MD);
    const root = makeTempDir("vs-sol-forge-");
    const contractsDir = path.join(root, "contracts");
    const emitted = await solidityTarget.emitOwner({
      root,
      ownerDir: contractsDir,
      namespace: "vault",
      owner: makeSolidityOwnerConfig(),
      specs,
      models,
      needed: ["vault", "num"],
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
        'fs_permissions = [{ access = "read", path = "./test/counterexamples" }]',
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
    fs.writeFileSync(path.join(contractsDir, "src", "Vault.sol"), VAULT_IMPL_SOL, "utf8");
    fs.writeFileSync(path.join(contractsDir, "test", "Vault.t.sol"), VAULT_TEST_SOL, "utf8");

    const mem = makeMemory(root);
    const owner = makeSolidityOwnerConfig();
    const tc = await solidityTarget.typecheck({
      root,
      ownerDir: contractsDir,
      dirPrefix: "contracts",
      owner,
      memory: mem,
    });
    expect(tc?.ok, tc?.detail).toBe(true);
    expect(fs.existsSync(path.join(contractsDir, "out", "Vault.sol", "Vault.abi.json"))).toBe(true);

    const tests = await solidityTarget.runTests?.({
      root,
      ownerDir: contractsDir,
      dirPrefix: "contracts",
      owner,
      specs,
      mode: "normal",
      fresh: true,
      memory: mem,
    });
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
});
