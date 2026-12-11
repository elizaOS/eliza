import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { onPath } from "../../run.ts";
import {
  computeStoryFingerprint,
  discoverCodeDirs,
  discoverStories,
  extractDirectImports,
  isRunnableTestPath,
  planQa,
  QA_INDEX_FILE,
  QA_INDEX_VERSION,
  QA_RECEIPTS_FILE,
  QA_SCHEMA_VERSION,
  readQaReceipts,
  runQaCommand,
  stripLeadingCodeDir,
} from "../index.ts";
import {
  assertPathWithinRoot,
  cargoRunner,
  foundryRunner,
  gradleRunner,
  parseCargoNextestJson,
  parseCargoTestOutput,
  parseFoundryTestJson,
  parseJunitXml,
  pytestRunner,
  resolveSafeGradlewPath,
  selectQaRunner,
  swiftRunner,
  vitestRunner,
} from "../runners.ts";

const cite = (specPath: string, title: string): string => `${specPath}, "${title}"`;
const dirsToClean: string[] = [];

function makeProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-qa-polyglot-"));
  dirsToClean.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

afterEach(() => {
  for (const dir of dirsToClean.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("qa/runners parsers and selection", () => {
  it("parses JUnit XML with passed, failed, error, CDATA, XML entities, and skipped testcases", () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="pytest" tests="4" failures="1" errors="1" skipped="1">
    <testcase classname="tests.test_math" name="test_add" file="tests/test_math.py" time="0.015" />
    <testcase classname="tests.test_math" name="test_sub" file="tests/test_math.py" time="0.025">
      <failure message="assert 1 == 2 &amp; ok"><![CDATA[AssertionError: 1 != 2 <expected>]]></failure>
    </testcase>
    <testcase classname="tests.test_math" name="test_err" time="0.005">
      <error message="RuntimeError">boom</error>
    </testcase>
    <testcase classname="tests.test_math" name="test_skip" time="0.001">
      <skipped message="not ready" />
    </testcase>
  </testsuite>
</testsuites>`;

    const cases = parseJunitXml(xml);
    expect(cases).toHaveLength(4);
    expect(cases[0]).toEqual({
      classname: "tests.test_math",
      name: "test_add",
      file: "tests/test_math.py",
      status: "passed",
      durationMs: 15,
      failureMessages: [],
    });
    expect(cases[1]!.status).toBe("failed");
    expect(cases[1]!.failureMessages[0]).toContain("assert 1 == 2 & ok");
    expect(cases[1]!.failureMessages[0]).toContain("AssertionError: 1 != 2 <expected>");
    expect(cases[2]!.status).toBe("failed");
    expect(cases[2]!.failureMessages[0]).toContain("RuntimeError");
    expect(cases[3]!.status).toBe("skipped");
  });

  it("parses cargo-nextest libtest-json-plus and standard cargo test output", () => {
    const nextest = [
      JSON.stringify({ type: "suite", event: "started", test_count: 3 }),
      JSON.stringify({ type: "test", event: "ok", name: "auth::test_login", exec_time: 0.012 }),
      JSON.stringify({ type: "test", event: "failed", name: "auth::test_reject", exec_time: 0.034, stdout: "assertion failed: left == right" }),
      JSON.stringify({ type: "test", event: "ignored", name: "auth::test_slow", exec_time: 0 }),
    ].join("\n");

    const nextestAssertions = parseCargoNextestJson(nextest);
    expect(nextestAssertions).toHaveLength(3);
    expect(nextestAssertions[0]).toMatchObject({ fullName: "auth::test_login", title: "test_login", status: "passed", durationMs: 12 });
    expect(nextestAssertions[1]).toMatchObject({ fullName: "auth::test_reject", status: "failed", durationMs: 34 });
    expect(nextestAssertions[1]!.failureMessages[0]).toContain("assertion failed");
    expect(nextestAssertions[2]!.status).toBe("skipped");

    const cargoStd = [
      "running 3 tests",
      "test auth::test_login ... ok",
      "test auth::test_reject ... FAILED",
      "test auth::test_slow ... ignored",
      "",
      "failures:",
      "",
      "---- auth::test_reject stdout ----",
      "thread 'auth::test_reject' panicked at 'boom'",
      "",
      "failures:",
      "    auth::test_reject",
      "",
      "test result: FAILED. 1 passed; 1 failed; 1 ignored",
    ].join("\n");

    const cargoAssertions = parseCargoTestOutput(cargoStd);
    expect(cargoAssertions).toHaveLength(3);
    expect(cargoAssertions[0]!.status).toBe("passed");
    expect(cargoAssertions[1]!.status).toBe("failed");
    expect(cargoAssertions[1]!.failureMessages[0]).toContain("panicked at 'boom'");
    expect(cargoAssertions[2]!.status).toBe("skipped");
  });

  it("parses forge test --json output with compiler log preamble and mixed duration formats", () => {
    const forgeOut = [
      "[⠒] Compiling...",
      "[⠑] Compiling 1 files with Solc 0.8.28",
      JSON.stringify({
        "test/Vault.t.sol:VaultTest": {
          duration: { secs: 0, nanos: 12_000_000 },
          test_results: {
            "testDeposit()": { status: "Success", reason: null, duration: { secs: 0, nanos: 4_000_000 }, decoded_logs: [] },
            "testWithdrawOverdraft()": {
              status: "Failure",
              reason: "InsufficientBalance()",
              duration: "3.5ms",
              decoded_logs: ["balance=0"],
            },
          },
        },
      }),
    ].join("\n");

    const parsed = parseFoundryTestJson(forgeOut);
    const vault = parsed.get("test/Vault.t.sol");
    expect(vault).toBeDefined();
    expect(vault!.passed).toBe(false);
    expect(vault!.assertions).toHaveLength(2);
    expect(vault!.assertions[0]).toMatchObject({ title: "testDeposit()", status: "passed", durationMs: 4 });
    expect(vault!.assertions[1]).toMatchObject({ title: "testWithdrawOverdraft()", status: "failed", durationMs: 4 });
    expect(vault!.messages[0]).toContain("InsufficientBalance()");
    expect(vault!.messages[0]).toContain("balance=0");
  });

  it("selects the right QaRunner for every language extension and ownerLang", () => {
    expect(selectQaRunner("test/app.test.ts")).toBe(vitestRunner);
    expect(selectQaRunner("crates/api/tests/auth.rs")).toBe(cargoRunner);
    expect(selectQaRunner("services/ml/tests/test_score.py")).toBe(pytestRunner);
    expect(selectQaRunner("contracts/test/Vault.t.sol")).toBe(foundryRunner);
    expect(selectQaRunner("ios/Tests/AppTests.swift")).toBe(swiftRunner);
    expect(selectQaRunner("android/app/src/test/kotlin/AppTest.kt")).toBe(gradleRunner);
    expect(selectQaRunner("unknown/file", "rust")).toBe(cargoRunner);
    expect(selectQaRunner("unknown/file", "python")).toBe(pytestRunner);
    expect(selectQaRunner("unknown/file", "solidity")).toBe(foundryRunner);
    expect(selectQaRunner("unknown/file", "swift")).toBe(swiftRunner);
    expect(selectQaRunner("unknown/file", "kotlin")).toBe(gradleRunner);
  });

  it("enforces path containment and Gradle wrapper symlink/executability safety", () => {
    const outside = makeProject({ "evil.sh": "#!/bin/sh\necho pwned\n" });
    fs.chmodSync(path.join(outside, "evil.sh"), 0o755);

    const root = makeProject({
      "android/settings.gradle.kts": 'include(":app")\n',
      "android/gradlew-nonexec": "#!/bin/sh\nexit 0\n",
    });

    expect(() => assertPathWithinRoot(root, "../outside.py")).toThrow(/escapes project root/i);
    expect(() => assertPathWithinRoot(root, "/etc/passwd")).toThrow(/must be relative/i);

    const gradlewPath = path.join(root, "android", "gradlew");
    fs.symlinkSync(path.join(outside, "evil.sh"), gradlewPath);
    expect(() => resolveSafeGradlewPath(root, path.join(root, "android"))).toThrow(/escapes repository containment/i);

    fs.unlinkSync(gradlewPath);
    fs.writeFileSync(gradlewPath, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    expect(() => resolveSafeGradlewPath(root, path.join(root, "android"))).toThrow(/not executable/i);

    fs.chmodSync(gradlewPath, 0o755);
    expect(resolveSafeGradlewPath(root, path.join(root, "android"))).toBe(fs.realpathSync(gradlewPath));
  });
});

describe("qa/stories & qa/cache polyglot discovery and import closures", () => {
  it("discovers polyglot codeDirs, strips owner prefixes by longest match, and classifies runnable tests", () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({
        spec: { owners: { api: { dir: "crates/api", lang: "rust" }, vault: { dir: "contracts", lang: "solidity" } } },
      }),
      "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
      "crates/api/Cargo.toml": '[package]\nname = "api"\nversion = "0.1.0"\n',
      "contracts/foundry.toml": '[profile.default]\nsrc = "src"\n',
      "ml/pyproject.toml": '[project]\nname = "ml"\n',
      "ios/Package.swift": "// swift-tools-version: 5.9\n",
      "android/settings.gradle.kts": 'include(":app")\n',
      "android/app/build.gradle.kts": "",
    });

    const dirs = discoverCodeDirs(root);
    expect(dirs).toContain("crates/api/");
    expect(dirs).toContain("contracts/");
    expect(dirs).toContain("ml/");
    expect(dirs).toContain("ios/");
    expect(dirs).toContain("android/");

    expect(stripLeadingCodeDir("crates/api/tests/auth.rs", dirs)).toBe("tests/auth.rs");
    expect(stripLeadingCodeDir("contracts/test/Vault.t.sol", dirs)).toBe("test/Vault.t.sol");

    expect(isRunnableTestPath("crates/api/tests/auth.rs", dirs)).toBe(true);
    expect(isRunnableTestPath("crates/api/src/driver_vault.rs", dirs)).toBe(false);
    expect(isRunnableTestPath("ml/tests/test_predict.py", dirs)).toBe(true);
    expect(isRunnableTestPath("ml/tests/predict_test.py", dirs)).toBe(true);
    expect(isRunnableTestPath("contracts/test/Vault.t.sol", dirs)).toBe(true);
    expect(isRunnableTestPath("contracts/test/gen/VaultConformanceBase.t.sol", dirs)).toBe(false);
    expect(isRunnableTestPath("ios/Tests/AppTests.swift", dirs)).toBe(true);
    expect(isRunnableTestPath("android/app/src/test/kotlin/AppTest.kt", dirs)).toBe(true);
  });

  it("extracts direct imports across Rust, Python, Solidity (with remappings), Swift, and Kotlin and hashes polyglot locks", () => {
    const root = makeProject({
      "Cargo.toml": '[package]\nname = "my-crate"\nversion = "0.1.0"\n',
      "Cargo.lock": "# lock v1\n",
      "src/lib.rs": "pub mod math;\n",
      "src/math.rs": "pub fn add(a: i32, b: i32) -> i32 { a + b }\n",
      "tests/calc.rs": "use my_crate::math::add;\n",
      "pyapp/pyproject.toml": '[project]\nname = "pyapp"\n',
      "pyapp/uv.lock": "version = 1\n",
      "pyapp/src/pkg/__init__.py": "",
      "pyapp/src/pkg/core.py": "from .helper import inc\n",
      "pyapp/src/pkg/helper.py": "def inc(x): return x + 1\n",
      "pyapp/tests/test_core.py": "from pkg.core import inc\n",
      "evm/foundry.toml": '[profile.default]\nsrc = "src"\n',
      "evm/remappings.txt": "@vault/=src/\n",
      "evm/src/Vault.sol": "contract Vault {}\n",
      "evm/test/Vault.t.sol": 'import {Vault} from "@vault/Vault.sol";\n',
      "ios/Package.swift": "// swift-tools-version: 5.9\n",
      "ios/Sources/Core/Counter.swift": "struct Counter {}\n",
      "ios/Tests/CoreTests/CounterTests.swift": "final class CounterTests {}\n",
      "android/build.gradle.kts": "",
      "android/src/main/kotlin/Counter.kt": "class Counter\n",
      "android/src/test/kotlin/CounterTest.kt": "class CounterTest\n",
      "spec/index.md": [
        "# Polyglot App",
        "",
        "## Story: Add numbers",
        "",
        "Adds two integers.",
      ].join("\n"),
    });

    const realRoot = fs.realpathSync(root);

    const rsLib = extractDirectImports(realRoot, path.join(realRoot, "src/lib.rs"), "pub mod math;\n");
    expect(rsLib.files).toEqual(["src/math.rs"]);
    const rsTest = extractDirectImports(realRoot, path.join(realRoot, "tests/calc.rs"), "use my_crate::math::add;\n");
    expect(rsTest.files).toEqual(["src/lib.rs", "src/math.rs"]);

    const pyCore = extractDirectImports(realRoot, path.join(realRoot, "pyapp/src/pkg/core.py"), "from .helper import inc\n");
    expect(pyCore.files).toEqual(["pyapp/src/pkg/helper.py"]);
    const pyTest = extractDirectImports(realRoot, path.join(realRoot, "pyapp/tests/test_core.py"), "from pkg.core import inc\n");
    expect(pyTest.files).toEqual(["pyapp/src/pkg/core.py"]);

    const solTest = extractDirectImports(realRoot, path.join(realRoot, "evm/test/Vault.t.sol"), 'import {Vault} from "@vault/Vault.sol";\n');
    expect(solTest.files).toEqual(["evm/src/Vault.sol"]);

    const swiftTest = extractDirectImports(realRoot, path.join(realRoot, "ios/Tests/CoreTests/CounterTests.swift"), "");
    expect(swiftTest.files).toEqual(["ios/Sources/Core/Counter.swift"]);

    const ktTest = extractDirectImports(realRoot, path.join(realRoot, "android/src/test/kotlin/CounterTest.kt"), "");
    expect(ktTest.files).toEqual(["android/src/main/kotlin/Counter.kt"]);

    // Verify QA schema v1 + index v2 + Cargo.lock invalidation
    expect(QA_SCHEMA_VERSION).toBe(1);
    expect(QA_INDEX_VERSION).toBe(2);

    fs.writeFileSync(
      path.join(root, "tests/calc.rs"),
      `// ${cite("spec/index.md", "Story: Add numbers")}\nuse my_crate::math::add;\n`,
      "utf8",
    );
    const stories = discoverStories(root);
    expect(stories).toHaveLength(1);
    expect(stories[0]!.testFiles).toEqual(["tests/calc.rs"]);

    const fp1 = computeStoryFingerprint(root, stories[0]!);
    expect(fp1.closureFiles).toContain("src/math.rs");
    expect(fp1.trackedFiles).toContain("Cargo.toml");
    expect(fp1.trackedFiles).toContain("Cargo.lock");

    fs.writeFileSync(path.join(root, "Cargo.lock"), "# lock v2\n", "utf8");
    const fp2 = computeStoryFingerprint(root, stories[0]!);
    expect(fp2.fingerprint).not.toBe(fp1.fingerprint);

    const plan = planQa(root);
    expect(plan.stories).toHaveLength(1);
    const rawIndex = JSON.parse(fs.readFileSync(path.join(root, QA_INDEX_FILE), "utf8")) as { version: number };
    expect(rawIndex.version).toBe(2);
  });
});

describe("qa/runners live execution (pytest, cargo, forge) & injection safety", () => {
  const hasPytest = Boolean(onPath("pytest"));
  const hasCargo = Boolean(onPath("cargo"));
  const hasForge = Boolean(onPath("forge"));

  it.skipIf(!hasPytest)("executes live pytest stories via runQaCommand with surgical filtering, caching, and injection safety", async () => {
    const markerFile = path.join(os.tmpdir(), `vibestack-inj-${process.pid}-${Date.now()}`);
    const maliciousTitle = `Story: Safe; touch ${markerFile}; $(id)`;
    const root = makeProject({
      "pyproject.toml": '[project]\nname = "calc"\nversion = "0.1.0"\n',
      "spec/index.md": [
        "# Calc",
        "",
        `## ${maliciousTitle}`,
        "",
        "Adds numbers safely.",
        "",
        "## Story: Failing subtract",
        "",
        "Fails intentionally for evidence check.",
      ].join("\n"),
      "src/calc.py": "def add(a, b):\n    return a + b\n",
      "tests/test_calc.py": [
        "import sys, os",
        'sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))',
        "from calc import add",
        "",
        `# ${cite("spec/index.md", maliciousTitle)}`,
        "def test_add_safe():",
        "    assert add(2, 3) == 5",
        "",
        `# ${cite("spec/index.md", "Story: Failing subtract")}`,
        "def test_sub_fail():",
        "    assert 1 == 2",
      ].join("\n"),
    });

    // Run only the passing story with a shell-metacharacter title (surgical -k skips test_sub_fail!)
    let stdout = "";
    const code1 = await runQaCommand(
      ["run", "--story", "Safe", "--json"],
      root,
      { stdout: (s) => { stdout += s; }, stderr: () => {} },
    );
    expect(code1).toBe(0);
    expect(fs.existsSync(markerFile)).toBe(false);

    const res1 = JSON.parse(stdout) as { ok: boolean; recorded: Array<{ status: string }> };
    expect(res1.ok).toBe(true);
    expect(res1.recorded).toHaveLength(1);
    expect(res1.recorded[0]!.status).toBe("pass");

    // Existing v1 receipts schema preserved
    const receipts = readQaReceipts(root);
    expect(receipts.version).toBe(1);
    expect(fs.existsSync(path.join(root, QA_RECEIPTS_FILE))).toBe(true);

    // Second run on same story hits cache (skipped)
    let stdout2 = "";
    const code2 = await runQaCommand(
      ["run", "--story", "Safe", "--changed", "--json"],
      root,
      { stdout: (s) => { stdout2 += s; }, stderr: () => {} },
    );
    expect(code2).toBe(0);
    expect((JSON.parse(stdout2) as { skipped: boolean }).skipped).toBe(true);
  }, 30_000);

  it.skipIf(!hasCargo)("executes live cargo tests via runQaCommand and records v1 receipts", async () => {
    const root = makeProject({
      "Cargo.toml": [
        "[package]",
        'name = "qa_demo_crate"',
        'version = "0.1.0"',
        'edition = "2021"',
      ].join("\n"),
      "spec/index.md": [
        "# Rust Demo",
        "",
        "## Story: Compute sum",
        "",
        "Adds two u64 values.",
      ].join("\n"),
      "src/lib.rs": "pub fn sum(a: u64, b: u64) -> u64 { a + b }\n",
      "tests/sum_test.rs": [
        `// ${cite("spec/index.md", "Story: Compute sum")}`,
        "#[test]",
        "fn test_sum_works() {",
        "    assert_eq!(qa_demo_crate::sum(20, 22), 42);",
        "}",
      ].join("\n"),
    });

    async function runChangedQaJson(root: string): Promise<{ ok: boolean; ranTestFiles: string[]; recorded: Array<{ status: string }> }> {
      let stdout = "";
      const code = await runQaCommand(
        ["run", "--changed", "--json"],
        root,
        { stdout: (s) => { stdout += s; }, stderr: () => {} },
      );
      expect(code).toBe(0);
      return JSON.parse(stdout) as { ok: boolean; ranTestFiles: string[]; recorded: Array<{ status: string }> };
    }

    const payload = await runChangedQaJson(root);
    expect(payload.ok).toBe(true);
    expect(payload.ranTestFiles).toEqual(["tests/sum_test.rs"]);
    expect(payload.recorded[0]!.status).toBe("pass");
  }, 60_000);

  it.skipIf(!hasForge)("executes live forge tests via runQaCommand on a standalone Solidity contract", async () => {
    const root = makeProject({
      "foundry.toml": '[profile.default]\nsrc = "src"\ntest = "test"\nout = "out"\nlibs = []\n',
      "spec/index.md": [
        "# Vault",
        "",
        "## Story: Increment counter",
        "",
        "Increment increases count by 1.",
      ].join("\n"),
      "src/Counter.sol": [
        "// SPDX-License-Identifier: MIT",
        "pragma solidity ^0.8.20;",
        "contract Counter {",
        "    uint256 public count;",
        "    function inc() external { count += 1; }",
        "}",
      ].join("\n"),
      "test/Counter.t.sol": [
        "// SPDX-License-Identifier: MIT",
        "pragma solidity ^0.8.20;",
        'import {Counter} from "../src/Counter.sol";',
        "contract CounterTest {",
        `    // ${cite("spec/index.md", "Story: Increment counter")}`,
        "    function testIncrement() public {",
        "        Counter c = new Counter();",
        "        c.inc();",
        "        assert(c.count() == 1);",
        "    }",
        "}",
      ].join("\n"),
    });

    let stdout = "";
    expect(await runQaCommand(["run", "--changed", "--json"], root, { stdout: (s) => { stdout += s; }, stderr: () => {} })).toBe(0);
    const payload = JSON.parse(stdout) as { ok: boolean; ranTestFiles: string[]; recorded: Array<{ status: string }> };
    expect(payload.ok).toBe(true);
    expect(payload.ranTestFiles).toEqual(["test/Counter.t.sol"]);
    expect(payload.recorded[0]!.status).toBe("pass");
  }, 60_000);
});
