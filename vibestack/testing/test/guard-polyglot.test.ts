import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { decide, ownedReason } from "../../guard.ts";

const scratchRoots: string[] = [];

function makeRepo(prefix: string, entries: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratchRoots.push(root);
  Object.entries(entries).forEach(([relPath, body]) => {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, "utf8");
  });
  return root;
}

const editVerdict = (cwd: string, filePath: string, oldString: string, newString: string) =>
  decide({ tool: "Edit", cwd, filePath, edits: [{ oldString, newString }] }).kind;

afterAll(() => {
  scratchRoots.forEach((root) => fs.rmSync(root, { recursive: true, force: true }));
});

describe("guard.ts polyglot gen/ and non-git root protection", () => {
  it("guards gen/ across Rust, Solana, Python, Solidity, Swift, Kotlin without package.json or .git", () => {
    const rust = makeRepo("vs-guard-rs-", {
      "Cargo.toml": '[workspace]\nmembers = ["gen", "crates/app"]\n',
      "gen/Cargo.toml": '[package]\nname = "app-gen"\n',
      "gen/src/lib.rs": "pub fn step() {}\n",
      "src/lib.rs": "pub fn run() {}\n",
      "spec/lock.json": "{}\n",
    });
    expect(decide({ tool: "Edit", cwd: rust, filePath: "gen/src/lib.rs" }).kind).toBe("deny");
    expect(decide({ tool: "Bash", cwd: rust, command: "echo '// edit' > gen/src/lib.rs" }).kind).toBe("deny");
    expect(decide({ tool: "Write", cwd: rust, filePath: "NOTES.md" }).kind).toBe("deny");
    expect(decide({ tool: "Write", cwd: rust, filePath: "spec/lock.json" }).kind).toBe("deny");
    expect(decide({ tool: "Edit", cwd: rust, filePath: "src/lib.rs" }).kind).toBe("allow");

    const python = makeRepo("vs-guard-py-", {
      "pyproject.toml": '[project]\nname = "demo"\n',
      "gen/__init__.py": "",
      "gen/counter.py": "def step(): pass\n",
      "src/app.py": "def run(): pass\n",
    });
    expect(decide({ tool: "Edit", cwd: python, filePath: "gen/counter.py" }).kind).toBe("deny");
    expect(decide({ tool: "Bash", cwd: python, command: "sed -i '' 's/pass/return/' gen/counter.py" }).kind).toBe("deny");
    expect(decide({ tool: "Edit", cwd: python, filePath: "src/app.py" }).kind).toBe("allow");

    const solana = makeRepo("vs-guard-sol-", {
      "Anchor.toml": "[programs.localnet]\nvault = '1111'\n",
      "gen/Cargo.toml": '[package]\nname = "vault-gen"\n',
      "gen/src/lib.rs": "pub fn apply() {}\n",
    });
    expect(ownedReason(path.join(solana, "gen/src/lib.rs"))).toBeDefined();
    expect(decide({ tool: "Write", cwd: solana, filePath: "gen/src/lib.rs", content: "" }).kind).toBe("deny");

    const solidity = makeRepo("vs-guard-evm-", {
      "foundry.toml": "[profile.default]\nsrc = 'src'\n",
      "src/gen/IVault.sol": "interface IVault {}\n",
      "test/gen/ConformanceBase.t.sol": "contract ConformanceBase {}\n",
      "src/Vault.sol": "contract Vault {}\n",
    });
    expect(decide({ tool: "Edit", cwd: solidity, filePath: "src/gen/IVault.sol" }).kind).toBe("deny");
    expect(decide({ tool: "Edit", cwd: solidity, filePath: "test/gen/ConformanceBase.t.sol" }).kind).toBe("deny");
    expect(decide({ tool: "Edit", cwd: solidity, filePath: "src/Vault.sol" }).kind).toBe("allow");

    const swift = makeRepo("vs-guard-swift-", {
      "Package.swift": "// swift-tools-version: 6.0\n",
      "gen/CounterBridge.swift": "struct Counter {}\n",
      "Sources/App.swift": "struct App {}\n",
    });
    expect(decide({ tool: "Edit", cwd: swift, filePath: "gen/CounterBridge.swift" }).kind).toBe("deny");
    expect(decide({ tool: "Edit", cwd: swift, filePath: "Sources/App.swift" }).kind).toBe("allow");

    const kotlin = makeRepo("vs-guard-kt-", {
      "build.gradle.kts": "plugins {}\n",
      "gen/CounterBridge.kt": "class Counter\n",
      "src/main/kotlin/App.kt": "class App\n",
    });
    expect(decide({ tool: "Edit", cwd: kotlin, filePath: "gen/CounterBridge.kt" }).kind).toBe("deny");
    expect(decide({ tool: "Edit", cwd: kotlin, filePath: "src/main/kotlin/App.kt" }).kind).toBe("allow");

    const tsWithSrcGen = makeRepo("vs-guard-ts-srcgen-", {
      "vibestack.json": '{"defaults":{"lang":"ts"}}\n',
      "package.json": "{}\n",
      "src/gen/emitter.ts": "export const x = 1;\n",
      "test/fixtures/Cargo.toml": '[package]\nname = "fix"\n',
      "test/fixtures/gen/lib.rs": "pub fn x() {}\n",
    });
    expect(decide({ tool: "Edit", cwd: tsWithSrcGen, filePath: "src/gen/emitter.ts" }).kind).toBe("allow");
    expect(decide({ tool: "Edit", cwd: tsWithSrcGen, filePath: "test/fixtures/gen/lib.rs" }).kind).toBe("allow");
  });
});

describe("guard.ts polyglot test deletion and evidence protection", () => {
  it("asks before deleting polyglot test files or mutating/deleting traces under tests/ and Tests/", () => {
    const repo = makeRepo("vs-guard-tests-", {
      "vibestack.json": '{"defaults":{"lang":"rust"}}\n',
      "src/auth.rs": "pub fn a() {}\n",
      "src/auth_test.rs": "#[test] fn t() {}\n",
      "src/pkg/app.py": "def a(): pass\n",
      "src/pkg/test_auth.py": "def test_a(): pass\n",
      "src/pkg/auth_test.py": "def test_b(): pass\n",
      "src/Vault.sol": "contract Vault {}\n",
      "src/Vault.t.sol": "contract VaultTest {}\n",
      "Sources/App.swift": "struct App {}\n",
      "Sources/AppTests.swift": "final class AppTests {}\n",
      "Tests/AppTests/CounterTests.swift": "final class CounterTests {}\n",
      "src/App.kt": "class App\n",
      "src/CounterTest.kt": "class CounterTest\n",
      "androidTest/Instrumented.kt": "class Instrumented\n",
      "tests/traces/run.json": "{}\n",
      "Tests/counterexamples/fail.json": "{}\n",
      "tests/__traces__/bombadil/run.json": "{}\n",
    });

    const del = (file: string) => decide({ tool: "Bash", cwd: repo, command: `rm ${file}` }).kind;
    expect(del("src/auth_test.rs")).toBe("ask");
    expect(del("src/pkg/test_auth.py")).toBe("ask");
    expect(del("src/pkg/auth_test.py")).toBe("ask");
    expect(del("src/Vault.t.sol")).toBe("ask");
    expect(del("Sources/AppTests.swift")).toBe("ask");
    expect(del("Tests/AppTests/CounterTests.swift")).toBe("ask");
    expect(del("src/CounterTest.kt")).toBe("ask");
    expect(del("androidTest/Instrumented.kt")).toBe("ask");

    expect(del("src/auth.rs")).toBe("allow");
    expect(del("src/pkg/app.py")).toBe("allow");
    expect(del("src/Vault.sol")).toBe("allow");
    expect(del("Sources/App.swift")).toBe("allow");
    expect(del("src/App.kt")).toBe("allow");

    expect(del("tests/traces/run.json")).toBe("ask");
    expect(del("Tests/counterexamples/fail.json")).toBe("ask");
    expect(del("tests/__traces__/bombadil/run.json")).toBe("ask");
    expect(decide({ tool: "Edit", cwd: repo, filePath: "tests/traces/run.json" }).kind).toBe("ask");
    expect(decide({ tool: "Edit", cwd: repo, filePath: "Tests/counterexamples/fail.json" }).kind).toBe("ask");
  });
});

describe("guard.ts polyglot lint and stage config anti-weakening", () => {
  it("asks when Python configs (pyrightconfig.json, pyproject.toml, ruff.toml, mypy.ini) are weakened", () => {
    const repo = makeRepo("vs-guard-pycfg-", {
      "pyrightconfig.json": JSON.stringify({
        typeCheckingMode: "strict",
        include: ["src", "gen", "tests"],
        ignore: [],
        reportPrivateUsage: "error",
      }, null, 2),
      "pyproject.toml": [
        "[project]",
        'name = "demo"',
        'dependencies = ["fastapi"]',
        "",
        "[tool.ruff.lint]",
        'select = ["E", "F", "S", "B", "T20"]',
        'ignore = []',
        "",
        "[tool.mypy]",
        "strict = true",
      ].join("\n"),
      "ruff.toml": [
        "[lint]",
        'select = ["E", "F", "S"]',
        "ignore = []",
      ].join("\n"),
      "mypy.ini": [
        "[mypy]",
        "strict = True",
        "disallow_untyped_defs = True",
      ].join("\n"),
    });

    const edit = (filePath: string, oldString: string, newString: string) => editVerdict(repo, filePath, oldString, newString);

    expect(edit("pyrightconfig.json", '"strict"', '"basic"')).toBe("ask");
    expect(edit("pyrightconfig.json", '"ignore": []', '"ignore": ["gen"]')).toBe("ask");
    expect(edit("pyrightconfig.json", '"reportPrivateUsage": "error"', '"reportPrivateUsage": "none"')).toBe("ask");
    expect(edit("pyrightconfig.json", '"include": ["src", "gen", "tests"]', '"include": ["src", "gen", "tests", "emulators"]')).toBe("allow");

    expect(edit("pyproject.toml", "ignore = []", 'ignore = ["S101"]')).toBe("ask");
    expect(edit("pyproject.toml", 'select = ["E", "F", "S", "B", "T20"]', 'select = ["E", "F"]')).toBe("ask");
    expect(edit("pyproject.toml", "strict = true", "strict = false")).toBe("ask");
    expect(edit("pyproject.toml", 'dependencies = ["fastapi"]', 'dependencies = ["fastapi", "httpx"]')).toBe("allow");

    expect(edit("ruff.toml", "ignore = []", 'ignore = ["T201"]')).toBe("ask");
    expect(edit("ruff.toml", 'select = ["E", "F", "S"]', 'select = ["E", "F", "S", "B"]')).toBe("allow");

    expect(edit("mypy.ini", "strict = True", "strict = False")).toBe("ask");
    expect(edit("mypy.ini", "disallow_untyped_defs = True", "disallow_untyped_defs = False")).toBe("ask");

    expect(decide({ tool: "Bash", cwd: repo, command: "rm ruff.toml" }).kind).toBe("ask");
    expect(decide({ tool: "Bash", cwd: repo, command: "cat ruff.toml" }).kind).toBe("allow");
  });

  it("asks when Rust, Solidity, Swift, Kotlin, and vibestack.json configs are weakened", () => {
    const repo = makeRepo("vs-guard-polycfg-", {
      "Cargo.toml": [
        "[package]",
        'name = "demo"',
        'version = "0.1.0"',
        "",
        "[dependencies]",
        'serde = "1"',
        "",
        "[lints.rust]",
        'unsafe_code = "forbid"',
        "",
        "[lints.clippy]",
        'unwrap_used = "deny"',
      ].join("\n"),
      "clippy.toml": [
        "allow-unwrap-in-tests = false",
        "too-many-lines-threshold = 250",
      ].join("\n"),
      "foundry.toml": [
        "[profile.default]",
        "fuzz_runs = 1000",
        "fail_on_revert = true",
        "ffi = false",
      ].join("\n"),
      ".swiftlint.yml": [
        "strict: true",
        "opt_in_rules:",
        "  - force_unwrapping",
        "disabled_rules: []",
      ].join("\n"),
      "detekt.yml": [
        "build:",
        "  maxIssues: 0",
        "complexity:",
        "  LongMethod:",
        "    active: true",
        "    threshold: 250",
      ].join("\n"),
      "vibestack.json": JSON.stringify({
        defaults: { lang: "rust", verify: "kani", stages: { types: "required" } },
        spec: { owners: { core: { dir: ".", lang: "rust", stages: { audit: "required" } } } },
      }, null, 2),
    });

    const edit = (filePath: string, oldString: string, newString: string) => editVerdict(repo, filePath, oldString, newString);

    expect(edit("Cargo.toml", 'unsafe_code = "forbid"', 'unsafe_code = "allow"')).toBe("ask");
    expect(edit("Cargo.toml", 'unwrap_used = "deny"', 'unwrap_used = "warn"')).toBe("ask");
    expect(edit("Cargo.toml", 'serde = "1"', 'serde = "1"\ntokio = "1"')).toBe("allow");

    expect(edit("clippy.toml", "allow-unwrap-in-tests = false", "allow-unwrap-in-tests = true")).toBe("ask");
    expect(edit("clippy.toml", "too-many-lines-threshold = 250", "too-many-lines-threshold = 500")).toBe("ask");
    expect(edit("clippy.toml", "too-many-lines-threshold = 250", "too-many-lines-threshold = 200")).toBe("allow");

    expect(edit("foundry.toml", "fuzz_runs = 1000", "fuzz_runs = 10")).toBe("ask");
    expect(edit("foundry.toml", "fail_on_revert = true", "fail_on_revert = false")).toBe("ask");
    expect(edit("foundry.toml", "ffi = false", "ffi = true")).toBe("ask");
    expect(edit("foundry.toml", "fuzz_runs = 1000", "fuzz_runs = 2000")).toBe("allow");

    expect(edit(".swiftlint.yml", "strict: true", "strict: false")).toBe("ask");
    expect(edit(".swiftlint.yml", "disabled_rules: []", "disabled_rules: [force_try]")).toBe("ask");
    expect(edit(".swiftlint.yml", "  - force_unwrapping", "")).toBe("ask");

    expect(edit("detekt.yml", "active: true", "active: false")).toBe("ask");
    expect(edit("detekt.yml", "maxIssues: 0", "maxIssues: 10")).toBe("ask");
    expect(edit("detekt.yml", "threshold: 250", "threshold: 400")).toBe("ask");
    expect(edit("detekt.yml", "threshold: 250", "threshold: 200")).toBe("allow");

    expect(edit("vibestack.json", '"types": "required"', '"types": "skip"')).toBe("ask");
    expect(edit("vibestack.json", '"audit": "required"', '"audit": "skip"')).toBe("ask");
    expect(edit("vibestack.json", '"verify": "kani"', '"verify": "none"')).toBe("ask");
    expect(edit("vibestack.json", '"dir": "."', '"dir": "crates/core"')).toBe("allow");
  });
});
