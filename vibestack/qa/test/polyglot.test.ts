import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onPath } from "../../run.ts";
import {
  computeStoryFingerprint,
  discoverCodeDirs,
  discoverStories,
  extractDirectImports,
  gradleTarget,
  isRunnableTestPath,
  planQa,
  QA_INDEX_FILE,
  QA_INDEX_VERSION,
  QA_RECEIPTS_FILE,
  QA_SCHEMA_VERSION,
  readQaReceipts,
  recordQaReceipt,
  runQaCommand,
  stripLeadingCodeDir,
} from "../index.ts";
import {
  assertPathWithinRoot,
  buildQaPytestEnv,
  cargoRunner,
  detectMissingPrebuildRemediation,
  foundryRunner,
  gradleRunner,
  gradleTestTask,
  parseCargoArtifactExecutables,
  parseCargoNextestJson,
  parseCargoTestOutput,
  parseFoundryTestJson,
  parseJunitXml,
  pytestRunner,
  readCargoManifestPackageName,
  resolveCargoFileTarget,
  resolvePolyglotStoryTests,
  resolveSafeGradlewPath,
  selectQaRunner,
  swiftRunner,
  vitestRunner,
} from "../runners.ts";

const cite = (specPath: string, title: string): string => `${specPath}, "${title}"`;
const catalog = (version: string) => `[versions]
build = "${version}"
[plugins]
mobile-app = { id = "com.android.application", version.ref = "build" }
mobile_lib = "com.android.library:${version}"
android = { id = "org.jetbrains.kotlin.jvm", version = "2.1.0" }
`;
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

function settleIndex(root: string) {
  const index = path.join(root, QA_INDEX_FILE);
  const disk = JSON.parse(fs.readFileSync(index, "utf8")) as { files: Record<string, { settled: boolean }> };
  for (const entry of Object.values(disk.files)) entry.settled = true;
  fs.writeFileSync(index, JSON.stringify(disk));
}

function changedFingerprint(root: string, file: string, previous: string) {
  const current = planQa(root).stories[0]!;
  expect(current.trackedFiles).toContain(file);
  expect(current.fingerprint).not.toBe(previous);
  return current.fingerprint;
}

function checkTestEnvironment(root: string, key: string, value: string, unrelated: string) {
  const entry = () => planQa(root).stories[0]!;
  const initial = entry();
  recordQaReceipt(root, { storyId: initial.story.id, fingerprint: initial.fingerprint, status: "pass" });
  settleIndex(root);
  const before = new Map([key, unrelated].map((name) => [name, process.env[name]]));
  try {
    process.env[unrelated] = "other-profile";
    expect(entry().status).toBe("cached");
    process.env[key] = process.env[key] === value ? "" : value;
    expect(entry()).toMatchObject({ status: "stale", selected: true });
  } finally {
    for (const [name, original] of before) {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    }
  }
  expect(entry().status).toBe("cached");
}

async function checkDistinctActions(root: string, stories: ReturnType<typeof discoverStories>) {
  const run = async (args: string[]) => {
    let output = "";
    const code = await runQaCommand(["run", "--no-cache", "--json", ...args], root, {
      stdout: (s) => { output += s; }, stderr: () => {},
    });
    return { code, output, records: (JSON.parse(output) as { recorded: Array<{ storyId: string; status: string }> }).recorded };
  };
  const start = await run(["--story", "Start"]);
  expect(start.code, start.output).toBe(0);
  expect(start.records).toMatchObject([{ storyId: stories[0]!.id, status: "pass" }]);
  const both = await run(["--all"]);
  expect(both.code).not.toBe(0);
  expect(both.records).toMatchObject([{ storyId: stories[0]!.id, status: "pass" }, { storyId: stories[1]!.id, status: "fail" }]);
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

  it("keeps JUnit testcases and failure messages whose quoted attributes contain >", () => {
    const xml = `<testsuites><testsuite name="pytest" tests="2">
    <testcase classname="tests.test_math" name="test_gt > test_lt" time="0.001" />
    <testcase classname="tests.test_math" name='test_cmp' time="0.002">
      <failure message="assert 3 > 2">AssertionError</failure>
    </testcase>
  </testsuite></testsuites>`;

    const cases = parseJunitXml(xml);
    expect(cases).toHaveLength(2);
    expect(cases[0]).toMatchObject({ name: "test_gt > test_lt", status: "passed", durationMs: 1 });
    expect(cases[1]).toMatchObject({ name: "test_cmp", status: "failed", durationMs: 2 });
    expect(cases[1]!.failureMessages[0]).toContain("assert 3 > 2");
    expect(cases[1]!.failureMessages[0]).toContain("AssertionError");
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
      "test auth::not_really_run ... ok",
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
    expect(parseCargoTestOutput(cargoStd + "\nrunning 1 test\ntest another::story ... ok\n").at(-1)?.fullName).toBe("another::story");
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

  it("uses the nested Gradle wrapper and scopes Android tasks, filters and reports to their modules", async () => {
    const owner = "apps/phone/android/";
    const source = owner + "modules/inbox/src/test/kotlin/InboxTest.kt";
    const library = owner + "data/src/test/kotlin/DataTest.kt";
    const plain = owner + "core/src/test/kotlin/CoreTest.kt";
    const device = owner + "modules/inbox/src/androidTest/kotlin/DeviceTest.kt";
    const journey = (pkg: string, name: string) => [
      "package " + pkg,
      "import org.junit.Test",
      "class " + name + " {",
      "  // " + cite("spec/index.md", "Story: Open inbox"),
      "  @Test fun open() {}",
      "  @Test fun unrelated() {}",
      "}",
    ].join("\n");
    const root = makeProject({
      "spec/index.md": "# Mail\n\n## Story: Open inbox\n\nOpen mail.\n",
      "vibestack.json": JSON.stringify({ spec: { owners: { phone: { dir: owner, lang: "kotlin" } } } }),
      [owner + "settings.gradle.kts"]: 'include(":modules:inbox", ":data", ":core")',
      [owner + "gradle/libs.versions.toml"]: catalog("8.7.1"),
      [owner + "modules/inbox/build.gradle.kts"]: 'plugins { id("com.android.application") }',
      [owner + "data/build.gradle"]: "apply plugin: 'com.android.library'",
      [owner + "core/build.gradle.kts"]: 'plugins { kotlin("jvm") }\n// id("com.android.application")',
      [source]: journey("mobile", "InboxTest"),
      [library]: journey("local", "DataTest"),
      [plain]: journey("local", "CoreTest"),
      [device]: journey("mobile", "DeviceTest"),
    });
    const stories = discoverStories(root);
    expect(stories[0]!.testFiles).toEqual([plain, library, source]);
    const ownerDir = path.resolve(root, owner);
    const request = (file: string) => ({
      root, ownerDir, ownerRelPrefix: owner, testFiles: [file], storiesByFile: new Map([[file, stories]]), specDir: "spec",
    });
    for (const [file, module, task, method, plugins] of [
      [source, "modules/inbox", "testDebugUnitTest", "mobile.InboxTest.open", "alias(libs.plugins.mobile.app)"],
      [library, "data", "testDebugUnitTest", "local.DataTest.open", "alias libs.plugins.mobile.lib"],
      [plain, "core", "test", "local.CoreTest.open", "alias(libs.plugins.android); alias(libs.plugins.mobile.app) apply false /* alias(libs.plugins.mobile.lib) */"],
    ] as const) {
      const command = ":" + module.replaceAll("/", ":") + ":" + task;
      expect(gradleTarget(root, file)).toMatchObject({ dir: ownerDir, task: command });
      const expected = {
        args: [command, "--rerun", "--tests", method],
        reportDir: path.join(ownerDir, module, "build", "test-results", task),
      };
      expect(gradleTestTask(request(file))).toMatchObject(expected);
      fs.writeFileSync(path.join(ownerDir, module, file === library ? "build.gradle" : "build.gradle.kts"), "plugins { " + plugins + " }");
      expect(gradleTestTask(request(file))).toMatchObject(expected);
    }
    const result = await gradleRunner.runBatch(request(device));
    expect(result.exitCode).not.toBe(0);
    expect(result.remediation).toContain("connectedAndroidTest");
    if (process.platform === "win32") return;
    fs.writeFileSync(path.join(ownerDir, "gradlew"), [
      "#!/bin/sh",
      '(trap "" TERM; echo ready; sleep 3; echo late > leaked) &',
      "wait",
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("VIBESTACK_QA_TIMEOUT_MS", "1000");
    try {
      const expired = await gradleRunner.runBatch(request(plain));
      expect(expired.stdout).toContain("ready");
      expect(expired).toMatchObject({ timedOut: true, exitCode: 124 });
      expect(expired.fileResults.get(plain)?.passed).toBe(false);
      expect(fs.existsSync(path.join(ownerDir, "leaked"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("resolves Cargo workspace package names, targets, compiled artifacts, and pytest PYTHONPYCACHEPREFIX env", () => {
    const root = makeProject({
      "Cargo.toml": '[workspace]\nmembers = ["crates/my-worker", "crates/api"]\ndefault-members = ["crates/api"]\n',
      "crates/my-worker/Cargo.toml": '[package]\nname = "my-worker"\nversion = "0.1.0"\n',
      "crates/my-worker/tests/flow.rs": "#[test]\nfn test_flow() {}\n",
      "crates/my-worker/src/lib.rs": "pub fn run() {}\n",
      "crates/api/Cargo.toml": '[package]\nname = "api"\nversion = "0.1.0"\n',
      "crates/api/tests/http.rs": "#[test]\nfn test_http() {}\n",
    });

    expect(readCargoManifestPackageName(path.join(root, "crates/my-worker/Cargo.toml"))).toBe("my-worker");

    const workerTest = resolveCargoFileTarget(root, root, "", "crates/my-worker/tests/flow.rs", [], "spec");
    expect(workerTest.packageName).toBe("my-worker");
    expect(workerTest.targetKind).toBe("test");
    expect(workerTest.testTargetName).toBe("flow");

    const workerLib = resolveCargoFileTarget(root, root, "", "crates/my-worker/src/lib.rs", [], "spec");
    expect(workerLib.packageName).toBe("my-worker");
    expect(workerLib.targetKind).toBe("lib");

    const artifacts = parseCargoArtifactExecutables([
      JSON.stringify({
        reason: "compiler-artifact",
        target: { kind: ["test"], name: "flow", src_path: "/tmp/crates/my-worker/tests/flow.rs" },
        profile: { test: true },
        executable: "/tmp/target/debug/deps/flow-1234",
      }),
      JSON.stringify({
        reason: "compiler-artifact",
        target: { kind: ["lib"], name: "my_worker", src_path: "/tmp/crates/my-worker/src/lib.rs" },
        profile: { test: false },
        executable: null,
      }),
    ].join("\n"));
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({ executable: "/tmp/target/debug/deps/flow-1234", targetName: "flow" });

    const nextestPrefixed = parseCargoNextestJson(
      JSON.stringify({ type: "test", event: "ok", name: "my-worker::flow$test_flow", exec_time: 0.005 }),
    );
    expect(nextestPrefixed[0]).toMatchObject({ fullName: "test_flow", title: "test_flow", status: "passed" });

    const pyEnv = buildQaPytestEnv(root);
    expect(pyEnv.PYTHONPYCACHEPREFIX).toBe(path.join(root, ".spec-cache", "pycache"));
    expect(pyEnv.PYTHONDONTWRITEBYTECODE).toBeUndefined();
    const runDir = path.join(root, "qa-run");
    expect(buildQaPytestEnv(root, runDir).PYTHONPYCACHEPREFIX).toBe(path.join(runDir, "pycache"));
  });
});

describe("qa/stories & qa/cache polyglot discovery and import closures", () => {
  it("links only Gradle unit journeys and selects the cited method in its own package", async () => {
    const base = "android/lib/src/test/java/";
    const source = (pkg: string, story: string) => [
      "package " + pkg + ";",
      "import org.junit.Test;",
      "public final class CommandTest {",
      "  // " + cite("spec/index.md", "Story: " + story),
      "  @Test public void command() { " + (story === "Stop" ? "throw new AssertionError();" : "") + " }",
      "  @Test public void unrelated() { throw new AssertionError(); }",
      "  // " + cite("spec/index.md", "Story: " + story),
      "  @org.junit.Ignore",
      "  @Test",
      "  public void ignored() {}",
      "}",
    ].join("\n");
    const root = makeProject({
      "spec/index.md": "# Commands\n\n## Story: Start\n\nStart it.\n\n## Story: Stop\n\nStop it.\n",
      "android/settings.gradle": "// include ':detached'\ninclude ':lib'\n",
      "android/lib/build.gradle": "plugins { id 'java' }\ndependencies { testImplementation fileTree(dir: new File(gradle.gradleHomeDir, 'lib'), include: ['junit-4*.jar', 'hamcrest-core-*.jar']) }\n",
      [base + "first/CommandTest.java"]: source("first", "Start"),
      [base + "second/CommandTest.java"]: source("second", "Stop"),
      "android/lib/src/androidTest/java/DeviceTest.java": source("device", "Start"),
      "android/detached/build.gradle": "",
      "android/detached/src/test/java/CommandTest.java": source("detached", "Start"),
    });
    const stories = discoverStories(root);
    expect(stories[0]!.srcFiles).toEqual([]);
    for (const [index, pkg] of ["first", "second"].entries()) {
      const file = base + pkg + "/CommandTest.java";
      expect(stories[index]!.testFiles).toEqual([file]);
      expect(stories[index]!.journeyFiles).toEqual([file]);
      const methods = resolvePolyglotStoryTests(path.join(root, file), "gradle", stories);
      expect([...methods!.entries()]).toEqual([[stories[index]!.id, [pkg + ".CommandTest.command"]]]);
    }
    const gradle = onPath("gradle");
    if (gradle) {
      const lib = path.resolve(path.dirname(fs.realpathSync(gradle)), "../lib");
      if (fs.existsSync(lib) && fs.readdirSync(lib).some((file) => /^junit-4.*\.jar$/.test(file))) {
        await checkDistinctActions(root, stories);
      }
    }
  }, 120_000);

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
    expect(isRunnableTestPath("ml/tests/drivers/test_predict.py", dirs)).toBe(false);
    expect(isRunnableTestPath("ml/tests/driver_predict_test.py", dirs)).toBe(false);
    expect(isRunnableTestPath("contracts/test/Vault.t.sol", dirs)).toBe(true);
    expect(isRunnableTestPath("contracts/test/gen/VaultConformanceBase.t.sol", dirs)).toBe(false);
    expect(isRunnableTestPath("ios/Tests/AppTests.swift", dirs)).toBe(true);
    expect(isRunnableTestPath("android/app/src/test/kotlin/AppTest.kt", dirs)).toBe(true);
  });

  it("tracks multiline Python imports, fixture dependencies and pytest settings through the QA cache", () => {
    const root = makeProject({
      "pyproject.toml": '[project]\nname = "calc"\nversion = "0.1.0"\n',
      "spec/index.md": "# Demo\n\n## Story: Add\n\nAdd numbers.\n",
      "src/calc/__init__.py": "",
      "src/calc/core.py": "from . import (\n    counts as calc_counts,\n)\n",
      "src/calc/counts.py": "def total(): return 2\n",
      "fixture.py": "SCALE = 1\n",
      "src/fixture.py": "SCALE = 0\n",
      "src/unused.py": "VALUE = 42\n",
      "tests/conftest.py": "import pytest; from fixture import SCALE\n@pytest.fixture\ndef scale(): return SCALE\n",
      "tests/nested/test_counts.py": [
        "from calc import (",
        "    core as current,",
        ")",
        'text = """',
        "import unused",
        '"""',
        `# ${cite("spec/index.md", "Story: Add")}`,
        "def test_counts(scale): assert scale * current.calc_counts.total() == 2",
      ].join("\n"),
    });
    const story = discoverStories(root)[0]!;
    const initial = computeStoryFingerprint(root, story);
    expect(initial.closureFiles).toEqual(expect.arrayContaining([
      "src/calc/__init__.py", "src/calc/core.py", "src/calc/counts.py", "tests/conftest.py", "fixture.py",
    ]));
    expect(initial.closureFiles).not.toContain("src/unused.py");
    expect(initial.closureFiles).not.toContain("src/fixture.py");
    checkTestEnvironment(root, "PYTEST_ADDOPTS", "--collect-only", "NEXTEST_PROFILE");
    const unresolved = () => computeStoryFingerprint(root, story).unresolvedInput;
    try {
      for (const option of ["--lf", "--stepwise", "@args.txt", "--config-file=custom.ini", "-p local_fixtures", "-o pythonpath=custom"]) {
        vi.stubEnv("PYTEST_ADDOPTS", option);
        expect(unresolved(), option).toContain("PYTEST_ADDOPTS");
      }
      vi.stubEnv("PYTEST_ADDOPTS", "--tb=short -p no:cacheprovider");
      expect(unresolved()).toBeUndefined();
      vi.stubEnv("PYTEST_PLUGINS", "local_fixtures");
      expect(unresolved()).toContain("PYTEST_PLUGINS");
    } finally {
      vi.unstubAllEnvs();
    }
    const project = path.join(root, "pyproject.toml");
    fs.appendFileSync(project, '[tool.pytest.ini_options]\naddopts = "--last-failed"\n');
    expect(unresolved()).toContain("pyproject.toml");
    fs.writeFileSync(project, '[tool.pytest]\naddopts = ["--stepwise"]\n');
    expect(unresolved()).toContain("pyproject.toml");
    fs.writeFileSync(project, '[tool.pytest]\naddopts = ["--tb=short"]\n');
    expect(unresolved()).toBeUndefined();
    fs.writeFileSync(path.join(root, "pytest.ini"), "[pytest]\naddopts =\n  @args.txt\n");
    expect(unresolved()).toContain("pytest.ini");
    let prev = planQa(root).stories[0]!.fingerprint;
    for (const [file, change] of [["src/calc/counts.py", "def total(): return 3\n"], ["fixture.py", "SCALE = 2\n"], ["pytest.ini", "[pytest]\naddopts = -x\n"]]) {
      fs.writeFileSync(path.join(root, file), change);
      prev = changedFingerprint(root, file, prev);
    }
  });

  it("rejects settled Python QA receipts for an external import through a symlink or pytest pythonpath", () => {
    const root = makeProject({
      "spec/index.md": "# Demo\n\n## Story: Add\n\nAdd.\n",
      "src/calc.py": "from shared import PLUS\ndef add(n): return n + PLUS\n",
      "tests/test_calc.py": 'from src.calc import add\n# spec/index.md, "Story: Add"\ndef test_add(): assert add(1) == 2\n',
    });
    const external = makeProject({ "shared.py": "PLUS = 1\n" });
    const link = path.join(root, "src", "shared.py");
    const current = () => planQa(root).stories[0]!;
    const save = () => {
      const entry = current();
      recordQaReceipt(root, { storyId: entry.story.id, fingerprint: entry.fingerprint, status: "pass" });
      settleIndex(root);
    };
    save();
    fs.symlinkSync(path.join(external, "shared.py"), link);
    expect(current()).toMatchObject({ status: "stale", reason: expect.stringContaining("external Python imports") });
    fs.unlinkSync(link);
    fs.writeFileSync(path.join(root, "pytest.ini"), "[pytest]\npythonpath = " + JSON.stringify(external) + "\n");
    save();
    fs.writeFileSync(path.join(external, "shared.py"), "PLUS = 2\n");
    expect(current()).toMatchObject({ status: "stale", reason: expect.stringContaining("external Python imports") });
    fs.unlinkSync(path.join(root, "pytest.ini"));
    fs.mkdirSync(path.join(root, "lib"));
    fs.writeFileSync(path.join(root, "lib", "shared.py"), "PLUS = 1\n");
    try {
      vi.stubEnv("PYTHONPATH", "lib");
      save();
      expect(current()).toMatchObject({ status: "cached", closureFiles: expect.arrayContaining(["lib/shared.py"]) });
      vi.stubEnv("PYTHONPATH", external);
      save();
      expect(current()).toMatchObject({ status: "stale", reason: expect.stringContaining("external Python imports") });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects cache hits for dynamic pytest plugins, retaining literal plugins and unaffected stories", async () => {
    const test = 'from calc import add\n# spec/index.md, "Story: Add"\ndef test_add(value): assert add(value) == 2\n';
    const root = makeProject({
      "pyproject.toml": '[project]\nname = "calc"\nversion = "0.1.0"\n',
      "spec/index.md": [
        "# Demo", "", "## Story: Add", "", "Add.", "", "### Add one", "", "```quint", "pure def add(n: int): int = n + 1", "```",
        "", "## Story: Read", "", "Read.", "", "### Read value", "", "```quint", "pure val read = true", "```",
      ].join("\n"),
      "src/calc.py": '# spec/index.md, "Story: Add"\ndef add(value): return value + 1\n# spec/index.md, "Story: Read"\ndef read(): return True\n',
      "fixtures.py": "import pytest\n@pytest.fixture\ndef value(): return 1\n",
      "tests/test_add.py": "import os\npytest_plugins = [os.getenv('SELECTED', 'fixtures')]\n" + test,
      "tests/test_read.py": 'from calc import read\n# spec/index.md, "Story: Read"\ndef test_read(): assert read()\n',
    });
    const plan = () => planQa(root, { all: true }).stories;
    for (const { story, fingerprint } of plan()) recordQaReceipt(root, { storyId: story.id, fingerprint, status: "pass" });
    const [dynamic, ordinary] = plan();
    expect(dynamic).toMatchObject({ status: "stale", reason: expect.stringContaining("tests/test_add.py") });
    expect(ordinary.status).toBe("cached");
    let report = "";
    expect(await runQaCommand(["trace", "--json"], root, { stdout: (s) => { report += s; }, stderr: () => {} })).toBe(0);
    expect(JSON.parse(report).stories[0].qa.status).toBe("stale");
    for (const expression of [
      'pytest_plugins = ["fix" "tures"]',
      'name = "fixtures"; pytest_plugins = [name]',
      'alias = pytest_plugins = ["fixtures"]',
      'alias = (pytest_plugins) = ["fixtures"]',
      'alias, pytest_plugins = 1, ["fixtures"]',
      'pytest_plugins = []\npytest_plugins.append("fixtures")',
    ]) {
      fs.writeFileSync(path.join(root, "tests/test_add.py"), expression + "\n" + test);
      const [uncertain] = plan();
      recordQaReceipt(root, { storyId: uncertain.story.id, fingerprint: uncertain.fingerprint, status: "pass" });
      settleIndex(root);
      expect(plan()[0].status, expression).toBe("stale");
    }
    fs.writeFileSync(path.join(root, "tests/test_add.py"), 'pytest_plugins: list[str] = ["fixtures"]\n' + test);
    const [fixed] = plan();
    expect(fixed.closureFiles).toContain("fixtures.py");
    recordQaReceipt(root, { storyId: fixed.story.id, fingerprint: fixed.fingerprint, status: "pass" });
    expect(plan()[0].status).toBe("cached");
  });

  it("invalidates Python receipts for sibling helpers, imported packages and pytest plugins", () => {
    const root = makeProject({
      "pyproject.toml": '[project]\nname = "calc"\nversion = "0.1.0"\n[tool.pytest.ini_options]\npythonpath = ["custom"]\n',
      "spec/index.md": "# Demo\n\n## Story: Add\n\nAdd numbers.\n",
      "tests/conftest.py": [
        "pytest_plugins = (",
        '    "support.fixtures",  # "ignored"',
        ")",
        'text = """',
        'pytest_plugins = ["ignored"]',
        '"""',
      ].join("\n"),
      "support/__init__.py": "",
      "support/fixtures.py": "import pytest\nfrom support.coefficients import DEFAULT\n@pytest.fixture\ndef scale(): return DEFAULT\n",
      "support/coefficients.py": "from settings import DEFAULT\n",
      "custom/settings.py": "DEFAULT = 1\n",
      "settings.py": "DEFAULT = 0\n",
      "ignored.py": "",
      "tests/helpers.py": "from counts import total\n",
      "tests/counts.py": "def total(): return 1\n",
      "tests/test_calc.py": [
        "from helpers import total",
        `# ${cite("spec/index.md", "Story: Add")}`,
        "def test_counts(scale): assert scale * total() == 1",
      ].join("\n"),
    });
    const initial = planQa(root).stories[0]!;
    expect(initial.closureFiles).toEqual(expect.arrayContaining([
      "tests/helpers.py", "tests/counts.py", "support/__init__.py", "support/fixtures.py", "support/coefficients.py", "custom/settings.py",
    ]));
    expect(initial.closureFiles).not.toContain("ignored.py");
    expect(initial.closureFiles).not.toContain("settings.py");
    settleIndex(root);
    fs.mkdirSync(path.join(root, "tests/counts"));
    fs.writeFileSync(path.join(root, "tests/counts/__init__.py"), "def total(): return 2\n");
    const shadow = planQa(root).stories[0]!;
    expect(shadow.closureFiles).toContain("tests/counts/__init__.py");
    expect(shadow.closureFiles).not.toContain("tests/counts.py");
    expect(shadow.fingerprint).not.toBe(initial.fingerprint);
    let prev = shadow.fingerprint;
    for (const file of ["tests/counts/__init__.py", "custom/settings.py", "tests/__init__.py"]) {
      fs.appendFileSync(path.join(root, file), "\nCHANGED = True\n");
      prev = changedFingerprint(root, file, prev);
    }
  });

  it.each(["pytest.ini", ".pytest.ini", "setup.cfg", "tox.ini", "tests/pytest.ini"])(
    "resolves pytest pythonpath and invalidates settled imports after changes in %s", (config) => {
      const section = config === "setup.cfg" ? "[tool:pytest]" : "[pytest]";
      const settings = (dir: string) => section + "\npythonpath =\n  missing\n  \"" + dir + "\"\naddopts = -q\n";
      const prefix = config.startsWith("tests/") ? "../" : "";
      const root = makeProject({
        "spec/index.md": "# Task\n\n## Story: Read\n\nRead.\n",
        "tests/test_task.py": ["from task import read", '# spec/index.md, "Story: Read"', "def test_read(): assert read()"].join("\n"),
        "first path/task.py": "def read(): return True\n",
        "second/task.py": "def read(): return False\n",
        [config]: settings(prefix + "first path"),
      });
      const plan = () => planQa(root).stories[0]!;
      const initial = plan();
      expect(initial.closureFiles).toContain("first path/task.py");
      settleIndex(root);
      fs.writeFileSync(path.join(root, config), settings(prefix + "second"));
      const updated = plan();
      expect(updated.closureFiles).toContain("second/task.py");
      expect(updated.closureFiles).not.toContain("first path/task.py");
      expect(updated.fingerprint).not.toBe(initial.fingerprint);
      expect(plan().fingerprint).toBe(updated.fingerprint);
    },
  );

  it("extracts direct imports across Rust, Python, Solidity (with remappings), Swift, and Kotlin and hashes polyglot locks", () => {
    const root = makeProject({
      "Cargo.toml": '[package]\nname = "my-crate"\nversion = "0.1.0"\n',
      "Cargo.lock": "# lock v1\n",
      "src/lib.rs": "pub mod math;\n",
      "src/math.rs": [
        "pub fn add(a: i32, b: i32) -> i32 { a + b }",
        'pub const PAGE: &str = include_str!(r#"../assets/page.html"#);',
        'pub const DATA: &[u8] = include_bytes!("../assets/data.bin");',
        'const NOTE: &str = r#"include_str!("../assets/ignored.txt")"#;',
        '/* include_str!("../assets/ignored.txt") */',
        '#[path = r#"../shared/display.rs"#]',
        "mod view;",
        'const PATH: &str = r#"#[path = "../shared/unused.rs"] mod unused;"#;',
      ].join("\n"),
      "assets/page.html": "Initial",
      "assets/data.bin": "1234",
      "assets/ignored.txt": "Ignored",
      "shared/display.rs": "pub const DISPLAY: u8 = 1;",
      "shared/unused.rs": "pub const UNUSED: u8 = 0;",
      "src/math/view.rs": "pub const OTHER: u8 = 2;",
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
      "android/src/main/java/Step.java": "class Step {}\n",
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
    for (const reference of [
      "use my_crate::{math::{add as plus}};",
      "fn direct() { assert_eq!(my_crate::math::add(1,2), 3); }",
    ]) {
      expect(extractDirectImports(realRoot, path.join(realRoot, "tests/calc.rs"), reference).files).toEqual(rsTest.files);
    }
    const decoy = 'const EXAMPLE: &str = r#"my_crate::math::add()"#; /* use my_crate::math; */';
    expect(extractDirectImports(realRoot, path.join(realRoot, "tests/calc.rs"), decoy).files).toEqual([]);
    const embed = (expr: string) => extractDirectImports(realRoot, path.join(realRoot, "src/embed.rs"), `pub const PAGE: &str = include_str!(${expr});`);
    expect(embed('concat!(env!("CARGO_MANIFEST_DIR"), "/assets/page.html")')).toMatchObject({
      files: ["assets/page.html"], hasUnresolvedImport: false,
    });
    expect(embed('env!("PAGE_PATH")').hasUnresolvedImport).toBe(true);
    expect(embed('"../missing.html"').hasUnresolvedImport).toBe(true);

    const pyCore = extractDirectImports(realRoot, path.join(realRoot, "pyapp/src/pkg/core.py"), "from .helper import inc\n");
    expect(pyCore.files).toEqual(["pyapp/src/pkg/helper.py"]);
    const pyTest = extractDirectImports(realRoot, path.join(realRoot, "pyapp/tests/test_core.py"), "from pkg.core import inc\n");
    expect(pyTest.files).toEqual(["pyapp/src/pkg/__init__.py", "pyapp/src/pkg/core.py"]);

    const solTest = extractDirectImports(realRoot, path.join(realRoot, "evm/test/Vault.t.sol"), 'import {Vault} from "@vault/Vault.sol";\n');
    expect(solTest.files).toEqual(["evm/src/Vault.sol"]);

    const swiftTest = extractDirectImports(realRoot, path.join(realRoot, "ios/Tests/CoreTests/CounterTests.swift"), "");
    expect(swiftTest.files).toEqual(["ios/Sources/Core/Counter.swift"]);

    const ktTest = extractDirectImports(realRoot, path.join(realRoot, "android/src/test/kotlin/CounterTest.kt"), "");
    const javaFile = "android/src/main/java/Step.java";
    const kotlinFile = "android/src/main/kotlin/Counter.kt";
    expect(ktTest.files).toEqual([javaFile, kotlinFile]);
    expect(extractDirectImports(realRoot, path.join(realRoot, javaFile), "").files).toEqual([kotlinFile]);

    const helper = "android/lib/src/test/java/cache/Fixture.java";
    const debug = "android/lib/src/debug/java/Variant.java";
    const debugTest = "android/lib/src/testDebug/kotlin/Local.kt";
    const native = fs.realpathSync(makeProject({
      [helper]: "package cache; public class Fixture { public static int count() { return 1; } }",
      [debug]: "class Variant {}",
      [debugTest]: "class Local",
      "build.gradle": "sourceSets { main { java.srcDir 'extras' } }",
      "vibestack.json": JSON.stringify({ spec: { owners: { lib: { dir: "android/lib", lang: "kotlin" } } } }),
      "spec/index.md": "# Native\n\n## Story: Count\n\nCount.\n",
      "android/settings.gradle.kts": 'include(":lib")\n',
      "android/build.gradle.kts": "",
      "android/gradle/libs.versions.toml": catalog("8.7.1"),
      "android/gradle.properties": "android.useAndroidX=true\n",
      "android/lib/gradle.properties": "mode=sample\n",
      "android/lib/build.gradle": 'plugins { id "org.jetbrains.kotlin.jvm" }\n',
      "android/lib/src/main/kotlin/Counter.kt": "class Counter { fun count() = Increment.next(0) }\n",
      "android/lib/src/test/kotlin/CounterTest.kt": 'import kotlin.test.Test\nclass CounterTest {\n// spec/index.md, "Story: Count"\n@Test\nfun count() { check(Counter().count() == 1); check(Counter().count() == cache.Fixture.count()) }\n}\n',
      "android/lib/src/main/java/Increment.java": "class Increment { static int next(int x) { return x + 1; } }\n",
      "android/src/main/java/Unrelated.java": "class Unrelated {}\n",
      "ios/Package.swift": "// swift-tools-version: 5.9\n",
      "ios/Sources/Core/Counter.swift": '// spec/index.md, "Story: Count"\nstruct Counter {}\n',
    }));
    const entry = () => planQa(native).stories[0]!;
    const initial = entry();
    recordQaReceipt(native, { storyId: initial.story.id, fingerprint: initial.fingerprint, status: "pass" });
    settleIndex(native);
    fs.appendFileSync(path.join(native, "android/src/main/java/Unrelated.java"), "\n");
    expect(entry().status).toBe("cached");
    for (const [file, body] of [
      ["android/lib/src/main/java/Added.java", "class Added {}\n"],
      ["android/lib/src/main/kotlin/Added.kt", "class Added\n"],
      ["ios/Sources/Core/Added.swift", "struct Added {}\n"],
    ] as const) {
      settleIndex(native);
      fs.writeFileSync(path.join(native, file), body);
      changedFingerprint(native, file, initial.fingerprint);
      expect(entry().status).toBe("stale");
      fs.unlinkSync(path.join(native, file));
      expect(entry().status).toBe("cached");
    }
    let previous = initial.fingerprint;
    for (const file of ["android/lib/src/main/java/Increment.java", "android/lib/src/main/kotlin/Counter.kt", "android/lib/build.gradle", "android/settings.gradle.kts"]) {
      settleIndex(native);
      fs.appendFileSync(path.join(native, file), "\n");
      previous = changedFingerprint(native, file, previous);
    }
    expect(extractDirectImports(native, path.join(native, "android/lib/src/test/java/CounterTest.java"), "").files)
      .toEqual(["android/lib/src/main/java/Increment.java", "android/lib/src/main/kotlin/Counter.kt"]);

    expect(QA_SCHEMA_VERSION).toBe(1);
    expect(QA_INDEX_VERSION).toBe(7);

    const moduleBuild = path.join(native, "android/lib/build.gradle");
    const remember = () => {
      const { story, fingerprint } = entry();
      recordQaReceipt(native, { storyId: story.id, fingerprint, status: "pass" });
      settleIndex(native);
    };
    fs.appendFileSync(moduleBuild, 'println "sourceSets"\n// sourceSets { main {} }\n');
    remember();
    expect(entry().status).toBe("cached");
    fs.appendFileSync(path.join(native, debug), "\n");
    expect(entry().status).toBe("cached");
    fs.writeFileSync(path.join(native, helper), "package cache; public class Fixture { public static int count() { return 2; } }");
    expect(entry()).toMatchObject({ status: "stale", selected: true });
    fs.writeFileSync(path.join(native, helper), "package cache; public class Fixture { public static int count() { return 1; } }");
    expect(entry().status).toBe("cached");
    fs.writeFileSync(moduleBuild, "apply plugin: 'com.android.library'\n");
    for (const file of [debug, debugTest]) {
      remember();
      expect(entry().status).toBe("cached");
      fs.appendFileSync(path.join(native, file), "\n");
      expect(entry()).toMatchObject({ status: "stale", selected: true });
    }
    fs.writeFileSync(moduleBuild, "plugins { alias(libs.plugins.mobile.lib) }\n");
    for (const [file, value] of [
      ["android/gradle/libs.versions.toml", catalog("8.7.2")],
      ["android/gradle.properties", "android.useAndroidX=false\n"],
      ["android/lib/gradle.properties", "mode=other\n"],
      [debug, "class Variant { int x; }"],
      [debugTest, "class Local(val x: Int)"],
    ] as const) {
      remember();
      expect(entry().status).toBe("cached");
      fs.writeFileSync(path.join(native, file), value);
      expect(entry()).toMatchObject({ status: "stale", selected: true });
      expect(entry().trackedFiles).toContain(file);
    }
    fs.writeFileSync(moduleBuild, "plugins { alias(custom.plugins.mobile.lib) }\n");
    remember();
    expect(entry()).toMatchObject({ status: "stale", selected: true, reason: expect.stringContaining("plugin alias") });
    fs.writeFileSync(moduleBuild, "apply plugin: 'com.android.library'\nandroid { sourceSets { main { java.srcDir '../extra' } } }\n");
    remember();
    fs.mkdirSync(path.join(native, "android/extra"));
    fs.writeFileSync(path.join(native, "android/extra/Added.java"), "class Added {}");
    expect(entry()).toMatchObject({ status: "stale", selected: true, reason: expect.stringContaining("android/lib/build.gradle") });

    fs.writeFileSync(
      path.join(root, "tests/calc.rs"),
      `use my_crate::math::add;\n// ${cite("spec/index.md", "Story: Add numbers")}\n#[test]\nfn adds_numbers() { assert_eq!(add(2, 3), 5); }\n`,
      "utf8",
    );
    const stories = discoverStories(root);
    expect(stories).toHaveLength(1);
    expect(stories[0]!.testFiles).toEqual(["tests/calc.rs"]);

    const androidStory = { ...stories[0]!, srcFiles: [javaFile], testFiles: ["android/src/test/kotlin/CounterTest.kt"] };
    const mobile = computeStoryFingerprint(root, androidStory);
    expect(mobile.closureFiles).toEqual(expect.arrayContaining([javaFile, kotlinFile]));
    fs.writeFileSync(path.join(root, javaFile), "class Step { int n; }");
    const updated = computeStoryFingerprint(root, androidStory);
    expect(updated.fingerprint).not.toBe(mobile.fingerprint);
    fs.writeFileSync(path.join(root, "android/src/main/java/New.java"), "class New {}");
    expect(computeStoryFingerprint(root, androidStory).fingerprint).not.toBe(updated.fingerprint);

    const fp1 = computeStoryFingerprint(root, stories[0]!);
    expect(fp1.closureFiles).toContain("src/math.rs");
    expect(fp1.trackedFiles).toContain("Cargo.toml");
    expect(fp1.trackedFiles).toContain("Cargo.lock");
    expect(fp1.closureFiles).toContain("assets/page.html");
    expect(fp1.closureFiles).toContain("assets/data.bin");
    expect(fp1.closureFiles).not.toContain("assets/ignored.txt");
    expect(fp1.closureFiles).toContain("shared/display.rs");
    expect(fp1.closureFiles).not.toContain("shared/unused.rs");
    expect(fp1.closureFiles).not.toContain("src/math/view.rs");
    fs.writeFileSync(path.join(root, "shared/display.rs"), "pub const DISPLAY: u8 = 2;");
    const afterModule = computeStoryFingerprint(root, stories[0]!);
    expect(afterModule.fingerprint).not.toBe(fp1.fingerprint);
    fs.writeFileSync(path.join(root, "assets/page.html"), "Updated");
    const afterAsset = computeStoryFingerprint(root, stories[0]!);
    expect(afterAsset.fingerprint).not.toBe(fp1.fingerprint);
    expect(afterAsset.fingerprint).not.toBe(afterModule.fingerprint);

    fs.writeFileSync(path.join(root, "Cargo.lock"), "# lock v2\n", "utf8");
    const fp2 = computeStoryFingerprint(root, stories[0]!);
    expect(fp2.fingerprint).not.toBe(fp1.fingerprint);
    expect(fp2.fingerprint).not.toBe(afterAsset.fingerprint);

    const plan = planQa(root);
    expect(plan.stories).toHaveLength(1);
    const rawIndex = JSON.parse(fs.readFileSync(path.join(root, QA_INDEX_FILE), "utf8")) as { version: number };
    expect(rawIndex.version).toBe(QA_INDEX_VERSION);
    checkTestEnvironment(root, "NEXTEST_PROFILE", "coverage", "PYTEST_ADDOPTS");
    fs.mkdirSync(path.join(root, ".config"));
    const settings = ".config/nextest.toml";
    fs.writeFileSync(path.join(root, settings), '[profile.default]\ndefault-filter = "all()"\n');
    const configured = changedFingerprint(root, settings, fp2.fingerprint);
    settleIndex(root);
    fs.writeFileSync(path.join(root, settings), '[profile.default]\ndefault-filter = "none()"\n');
    changedFingerprint(root, settings, configured);
    const record = () => {
      const entry = planQa(root).stories[0]!;
      recordQaReceipt(root, { storyId: entry.story.id, fingerprint: entry.fingerprint, status: "pass" });
      return planQa(root).stories[0]!;
    };
    expect(record().status).toBe("cached");
    const cargo = path.join(root, "Cargo.toml");
    const manifest = fs.readFileSync(cargo, "utf8");
    fs.appendFileSync(cargo, '\n[dependencies]\nsibling = { path = "../untracked" }\n');
    expect(record()).toMatchObject({ status: "stale", selected: true, reason: expect.stringContaining("external Cargo dependency in Cargo.toml") });
    fs.writeFileSync(cargo, manifest);
    const build = path.join(root, "build.rs");
    fs.writeFileSync(build, 'fn main() { let _ = std::env::var("BUILD_MODE"); }');
    expect(record()).toMatchObject({ status: "stale", selected: true, reason: expect.stringContaining("Rust build input in build.rs") });
    fs.writeFileSync(build, 'fn main() { let _ = include_str!("policy.txt"); }');
    fs.writeFileSync(path.join(root, "policy.txt"), "allow");
    const built = record();
    expect(built.status).toBe("cached");
    expect(built.trackedFiles).toContain("policy.txt");
    fs.writeFileSync(path.join(root, "policy.txt"), "deny");
    expect(planQa(root).stories[0]!.status).toBe("stale");
    fs.unlinkSync(build);
    fs.mkdirSync(path.join(root, "rules/src"), { recursive: true });
    fs.writeFileSync(path.join(root, "rules/Cargo.toml"), '[package]\nname = "rules"\nversion = "0.1.0"\n');
    fs.appendFileSync(cargo, '\n[dependencies]\npolicy = { package = "rules", path = "rules" }\n');
    fs.appendFileSync(path.join(root, "src/math.rs"), '\npub fn adjustment() -> u8 { policy::delta() }');
    const lib = path.join(root, "rules/src/lib.rs");
    fs.writeFileSync(lib, "pub fn delta() -> u8 { 1 }");
    expect(record().trackedFiles).toContain("rules/src/lib.rs");
    settleIndex(root);
    fs.writeFileSync(lib, "pub fn delta() -> u8 { 2 }");
    expect(planQa(root).stories[0]!.status).toBe("stale");
    fs.appendFileSync(path.join(root, "src/math.rs"), '\nconst ROOT: &str = env!("CARGO_MANIFEST_DIR");');
    expect(record().status).toBe("cached");
    fs.appendFileSync(path.join(root, "src/math.rs"), '\nconst MODE: Option<&str> = option_env!("BUILD_MODE");');
    expect(record()).toMatchObject({ status: "stale", selected: true, reason: expect.stringContaining("Rust environment input in src/math.rs") });
    settleIndex(root);
    expect(record().status).toBe("stale");
    fs.appendFileSync(path.join(root, "src/math.rs"), '\nconst ASSET: &str = include_str!(env!("ASSET"));');
    expect(record()).toMatchObject({ status: "stale", selected: true, reason: expect.stringContaining("Rust include in src/math.rs") });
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

    try {
      vi.stubEnv("PYTHONOPTIMIZE", "1");
      vi.stubEnv("PYTEST_ADDOPTS", "--assert=plain");
      let failed = "";
      const code = await runQaCommand(["run", "--story", "Failing subtract", "--json"], root, {
        stdout: (s) => { failed += s; }, stderr: () => {},
      });
      expect(code, failed).toBe(1);
      expect(JSON.parse(failed).recorded).toMatchObject([{ status: "fail", note: expect.stringContaining("AssertionError") }]);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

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
        "    use std::io::Write;",
        '    std::fs::OpenOptions::new().create(true).append(true).open("runs").unwrap().write_all(b"1").unwrap();',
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
    const fresh = planQa(root, { all: true }).stories[0]!;
    expect(fresh.trackedFiles).toContain("Cargo.lock");
    expect(payload.recorded[0]).toMatchObject({ status: "pass", fingerprint: fresh.fingerprint });
    expect(fs.readFileSync(path.join(root, "runs"), "utf8")).toBe("11");
  }, 60_000);

  it.skipIf(!hasCargo)("rejects a source edit even when Cargo creates its first lockfile", async () => {
    const root = makeProject({
      "Cargo.toml": '[package]\nname = "edited"\nversion = "0.1.0"\nedition = "2021"\n',
      "spec/index.md": "# Demo\n\n## Story: Start\n\nStart it.\n",
      "src/lib.rs": "pub fn count() -> u32 { 1 }\n",
      "tests/updates.rs": [
        "use edited::count;",
        "// " + cite("spec/index.md", "Story: Start"),
        "#[test] fn it_runs() {",
        "    assert_eq!(count(), 1);",
        '    std::fs::write("src/lib.rs", "pub fn count() -> u32 { 1 }").unwrap();',
        "}",
      ].join("\n"),
    });
    let output = "";
    const code = await runQaCommand(["run", "--all", "--json"], root, {
      stdout: (s) => { output += s; }, stderr: () => {},
    });
    expect(code).toBe(1);
    expect(output).toContain("QA inputs changed during the run");
  }, 60_000);

  it.skipIf(!hasCargo)("attributes identically named inline tests to their binary and module", async () => {
    const root = makeProject({
      "Cargo.toml": '[package]\nname = "commands"\nversion = "0.1.0"\nedition = "2021"\n',
      "spec/index.md": "# Commands\n\n## Story: Start\n\nStart it.\n\n## Story: Stop\n\nStop it.\n",
      "src/main.rs": "fn main() {}\n",
      "src/bin/game.rs": [
        "fn main() {}",
        "fn player_count() -> u32 { 1 }",
        "#[cfg(test)]",
        "mod start {",
        "    // " + cite("spec/index.md", "Story: Start"),
        "    #[test] fn count() { assert_eq!(super::player_count(), 1); }",
        "}",
        "#[cfg(test)]",
        "mod stop {",
        "    // " + cite("spec/index.md", "Story: Stop"),
        "    #[test] fn count() { assert_eq!(super::player_count(), 0); }",
        "}",
      ].join("\n"),
    });
    const file = "src/bin/game.rs";
    const stories = discoverStories(root);
    expect(resolveCargoFileTarget(root, root, "", "src/main.rs", [], "spec")).toMatchObject({
      targetKind: "bin", testTargetName: "commands",
    });
    expect(resolveCargoFileTarget(root, root, "", file, stories.slice(0, 1), "spec")).toMatchObject({
      targetKind: "bin", testTargetName: "game", surgicalFns: ["start::count"],
    });
    await checkDistinctActions(root, stories);
  }, 60_000);

  it.skipIf(!hasCargo)("does not credit a configured-out Rust module for its sibling's assertion", async () => {
    const root = makeProject({
      "Cargo.toml": '[package]\nname = "panels"\nversion = "0.1.0"\nedition = "2021"\n[features]\nlegacy = []\n',
      "spec/index.md": "# Commands\n\n## Story: Start\n\nStart it.\n\n## Story: Stop\n\nStop it.\n",
      "src/lib.rs": 'mod start;\n#[cfg(feature = "legacy")]\n#[path = "old.rs"]\nmod stop;\n',
      ...Object.fromEntries(["Start", "Stop"].map((action) => [action === "Start" ? "src/start.rs" : "src/old.rs", [
        "pub fn count() -> u32 { 1 }",
        "#[cfg(test)]",
        "mod tests {",
        "    // " + cite("spec/index.md", "Story: " + action),
        "    #[test] fn count() { assert_eq!(super::count(), 1); }",
        "}",
      ].join("\n")])),
    });
    const stories = discoverStories(root);
    await checkDistinctActions(root, stories);
    const before = planQa(root).stories[0]!;
    expect(before.closureFiles).toContain("src/lib.rs");
    fs.writeFileSync(path.join(root, "src/lib.rs"), 'mod start;\n#[path = "old.rs"]\nmod stop;\n');
    expect(planQa(root).stories[0]!.fingerprint).not.toBe(before.fingerprint);
    const exact = resolvePolyglotStoryTests(path.join(root, "src/old.rs"), "cargo", stories);
    expect(exact?.get(stories[1]!.id)).toEqual(["stop::tests::count"]);
    expect(await runQaCommand(["run", "--all", "--json"], root, { stdout: () => {} })).toBe(0);
    fs.writeFileSync(path.join(root, "src/lib.rs"), [
      '#[cfg(not(feature = "legacy"))] #[path = "start.rs"] mod action;',
      '#[cfg(feature = "legacy")] #[path = "old.rs"] mod action;',
    ].join("\n"));
    let log = "";
    expect(await runQaCommand(["run", "--changed", "--json"], root, { stdout: (s) => { log += s; } })).toBe(1);
    expect(log).toContain("Ambiguous Rust module action");
    expect(JSON.parse(log).recorded).toMatchObject([{ status: "fail" }, { status: "fail" }]);
  }, 90_000);

  it.skipIf(!hasCargo)("runs a cited Rust submodule through its flat integration target and rejects ambiguous ownership", async () => {
    const root = makeProject({
      "Cargo.toml": '[package]\nname = "controls"\nversion = "0.1.0"\nedition = "2021"\n',
      "spec/index.md": "# Commands\n\n## Story: Start\n\nStart it.\n",
      "src/lib.rs": "pub fn count() -> u32 { 1 }\n",
      "tests/api.rs": "mod common;\n",
      "tests/common/mod.rs": [
        "// " + cite("spec/index.md", "Story: Start"),
        "#[test] fn works() { assert_eq!(controls::count(), 1); }",
      ].join("\n"),
    });
    const target = resolveCargoFileTarget(root, root, "", "tests/common/mod.rs", discoverStories(root), "spec");
    expect(target).toMatchObject({ targetKind: "test", testTargetName: "api", surgicalFns: ["common::works"] });
    let log = "";
    const run = () => runQaCommand(["run", "--changed", "--json"], root, { stdout: (s) => { log += s; } });
    expect(await run(), log).toBe(0);
    expect(JSON.parse(log).recorded).toMatchObject([{ status: "pass" }]);
    const fresh = planQa(root).stories[0]!;
    expect(fresh.status).toBe("cached");
    expect(fresh.closureFiles).toContain("tests/api.rs");
    fs.writeFileSync(path.join(root, "tests/other.rs"), "mod common;\n");
    log = "";
    expect(await run(), log).toBe(1);
    expect(log).toContain("Ambiguous Rust module common");
  }, 60_000);

  it.skipIf(!hasCargo)("keeps nested src/tests modules in their Cargo workspace library", async () => {
    const base = "crates/panel/";
    const source = (action: string, expected: number) => [
      "// " + cite("spec/index.md", "Story: " + action),
      "#[test] fn total() { assert_eq!(crate::count(), " + expected + "); }",
    ].join("\n");
    const root = makeProject({
      "Cargo.toml": '[workspace]\nmembers = ["crates/panel"]\nresolver = "2"\n',
      "spec/index.md": "# Commands\n\n## Story: Start\n\nStart it.\n\n## Story: Stop\n\nStop it.\n",
      [base + "Cargo.toml"]: '[package]\nname = "panel"\nversion = "0.1.0"\nedition = "2021"\n',
      [base + "src/lib.rs"]: "pub fn count() -> u32 { 1 }\n#[cfg(test)]\nmod tests;\n",
      [base + "src/tests/mod.rs"]: "mod count;\nmod panel;",
      [base + "src/tests/count.rs"]: source("Start", 1),
      [base + "src/tests/panel/mod.rs"]: "mod count;",
      [base + "src/tests/panel/count.rs"]: source("Stop", 0),
    });
    const stories = discoverStories(root);
    for (const [dir, prefix] of [["", "tests"], ["panel/", "tests::panel"]] as const) {
      const file = base + "src/tests/" + dir + "count.rs";
      const selected = stories.filter((story) => story.journeyFiles.includes(file));
      expect(resolveCargoFileTarget(root, root, "", file, selected, "spec")).toMatchObject({
        targetKind: "lib", packageName: "panel", surgicalFns: [prefix + "::count::total"],
      });
    }
    await checkDistinctActions(root, stories);
  }, 60_000);

  it.skipIf(!hasCargo)("does not interpret printed output as evidence of a missing Cargo test", async () => {
    const root = makeProject({
      "Cargo.toml": '[package]\nname = "stream"\nversion = "0.1.0"\nedition = "2021"\n[features]\nlegacy = []\n',
      "spec/index.md": "# Commands\n\n## Story: Start\n\nStart it.\n",
      "src/lib.rs": "pub fn count() -> u32 { 1 }",
      "tests/stream.rs": [
        "// " + cite("spec/index.md", "Story: Start"),
        "#[test] fn active() { assert_eq!(stream::count(), 1); println!(\"test absent ... ok\"); }",
        "// " + cite("spec/index.md", "Story: Start"),
        '#[cfg(feature = "legacy")]',
        "#[test] fn absent() { assert_eq!(stream::count(), 1); }",
      ].join("\n"),
    });
    let output = "";
    const code = await runQaCommand(["run", "--all", "--json"], root, { stdout: (s) => { output += s; } });
    expect(code, output).toBe(1);
    expect(output).toContain("expected: absent");
  }, 60_000);

  it.skipIf(!hasCargo)("isolates a root test from a nested test with the same short name", async () => {
    const root = makeProject({
      "Cargo.toml": '[package]\nname = "buttons"\nversion = "0.1.0"\nedition = "2021"\n',
      "spec/index.md": "# Commands\n\n## Story: Start\n\nStart it.\n\n## Story: Stop\n\nStop it.\n",
      "src/lib.rs": "pub fn count() -> u32 { 1 }\n",
      "tests/controls.rs": [
        "// " + cite("spec/index.md", "Story: Start"),
        "#[test] fn count() { assert_eq!(buttons::count(), 1); }",
        "mod stop {",
        "    // " + cite("spec/index.md", "Story: Stop"),
        "    #[test] fn count() { assert_eq!(buttons::count(), 0); }",
        "}",
      ].join("\n"),
    });
    await checkDistinctActions(root, discoverStories(root));
  }, 60_000);

  it.skipIf(!hasCargo)("batches multi-file cargo workspace tests with -p <crate> including crates outside default-members", async () => {
    const root = makeProject({
      "Cargo.toml": [
        "[workspace]",
        'members = ["crates/alpha", "crates/beta-worker"]',
        'default-members = ["crates/alpha"]',
        'resolver = "2"',
      ].join("\n"),
      "crates/alpha/Cargo.toml": '[package]\nname = "alpha"\nversion = "0.1.0"\nedition = "2021"\n',
      "crates/alpha/src/lib.rs": "pub fn double(x: u64) -> u64 { x * 2 }\n",
      "crates/alpha/tests/first.rs": [
        `// ${cite("spec/index.md", "Story: Alpha first")}`,
        "#[test]",
        "fn test_first_ok() { assert_eq!(alpha::double(3), 6); }",
      ].join("\n"),
      "crates/alpha/tests/second.rs": [
        `// ${cite("spec/index.md", "Story: Alpha second")}`,
        "#[test]",
        "fn test_second_ok() { assert_eq!(alpha::double(5), 10); }",
      ].join("\n"),
      "crates/beta-worker/Cargo.toml": '[package]\nname = "beta-worker"\nversion = "0.1.0"\nedition = "2021"\n',
      "crates/beta-worker/src/lib.rs": "pub fn triple(x: u64) -> u64 { x * 3 }\n",
      "crates/beta-worker/tests/worker_flow.rs": [
        `// ${cite("spec/index.md", "Story: Beta worker")}`,
        "#[test]",
        "fn test_beta_ok() { assert_eq!(beta_worker::triple(4), 12); }",
      ].join("\n"),
      "spec/index.md": [
        "# Workspace Demo",
        "",
        "## Story: Alpha first",
        "First alpha story.",
        "",
        "## Story: Alpha second",
        "Second alpha story.",
        "",
        "## Story: Beta worker",
        "Worker story outside default-members.",
      ].join("\n"),
    });

    let stdout = "";
    const code = await runQaCommand(
      ["run", "--all", "--json"],
      root,
      { stdout: (s) => { stdout += s; }, stderr: () => {} },
    );
    expect(code).toBe(0);
    const payload = JSON.parse(stdout) as { ok: boolean; ranTestFiles: string[]; recorded: Array<{ status: string }> };
    expect(payload.ok).toBe(true);
    expect([...payload.ranTestFiles].sort()).toEqual([
      "crates/alpha/tests/first.rs",
      "crates/alpha/tests/second.rs",
      "crates/beta-worker/tests/worker_flow.rs",
    ]);
    expect(payload.recorded).toHaveLength(3);
    expect(payload.recorded.every((r) => r.status === "pass")).toBe(true);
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

  it("detects Python/Rust missing-gen remediation and resolves #[rstest]/#[proptest] with string-aware braces", () => {
    expect(detectMissingPrebuildRemediation(["ModuleNotFoundError: No module named 'gen.counter'"])).toContain("vibestack gen");
    expect(detectMissingPrebuildRemediation(["error[E0463]: can't find crate for `demo_gen`"])).toContain("cargo build");

    const root = makeProject({
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
      "spec/index.md": "# Demo\n\n## Story: Brace safety\n\nHandles braces.\n",
      "tests/flow.rs": [
        "#[rstest]",
        "fn test_brace_string() {",
        '    let _ = "}";',
        `    // ${cite("spec/index.md", "Story: Brace safety")}`,
        "}",
      ].join("\n"),
    });
    const stories = discoverStories(root);
    const mapped = resolvePolyglotStoryTests(path.join(root, "tests/flow.rs"), "cargo", stories, "spec");
    expect(mapped?.get(stories[0]!.id)).toEqual(["test_brace_string"]);
  });

  it("extracts Rust surgical test names nested inside proptest! macro blocks", () => {
    const root = makeProject({
      "Cargo.toml": '[package]\nname = "props"\nversion = "0.1.0"\n',
      "spec/index.md": [
        "# Props",
        "",
        "## Story: Deposit",
        "Deposits increase balance.",
        "",
        "## Story: Withdraw",
        "Withdrawals decrease balance.",
        "",
        "## Story: Reset",
        "Reset clears balance.",
      ].join("\n"),
      "tests/props.rs": [
        "use proptest::prelude::*;",
        "",
        "proptest! {",
        "    #![proptest_config(ProptestConfig::with_cases(32))]",
        "",
        `    // ${cite("spec/index.md", "Story: Deposit")}`,
        "    #[test]",
        "    fn prop_deposit(x in 0i64..100) {",
        "        assert!(x >= 0);",
        "    }",
        "",
        `    // ${cite("spec/index.md", "Story: Withdraw")}`,
        "    #[test] fn prop_withdraw(x in 0i64..100) {",
        "        assert!(x >= 0);",
        "    }",
        "}",
        "",
        `// ${cite("spec/index.md", "Story: Reset")}`,
        "proptest! {",
        "    #![proptest_config(ProptestConfig {",
        "        cases: 16,",
        "        ..ProptestConfig::default()",
        "    })]",
        "    #[test]",
        "    fn prop_reset(x in 0i64..10) {",
        "        assert!(x >= 0);",
        "    }",
        "}",
      ].join("\n"),
      "tests/inline_and_multi.rs": [
        "use proptest::prelude::*;",
        "",
        `// ${cite("spec/index.md", "Story: Deposit")}`,
        "proptest! { #[test] fn prop_inline_deposit(x in 0i64..10) { assert!(x >= 0); } }",
        "",
        `// ${cite("spec/index.md", "Story: Withdraw")}`,
        "proptest! {",
        "    #[test]",
        "    fn prop_multi_a(x in 0i64..10) { assert!(x >= 0); }",
        "    #[test]",
        "    fn prop_multi_b(x in 0i64..10) { assert!(x >= 0); }",
        "}",
      ].join("\n"),
      "tests/attrs_edge.rs": [
        `// ${cite("spec/index.md", "Story: Deposit")}`,
        "#[test]",
        "#[should_panic(",
        '    expected = "boom [ok]"',
        ")]",
        'fn test_multiline_outer_attr() { panic!("boom [ok]"); }',
        "",
        `// ${cite("spec/index.md", "Story: Reset")}`,
        "proptest! { #![proptest_config(ProptestConfig::with_cases(4))] #[test] fn prop_inline_inner_attr(x in 0i64..5) { assert!(x >= 0); } }",
      ].join("\n"),
    });

    const stories = discoverStories(root);
    const deposit = stories.find((s) => s.title === "Story: Deposit")!;
    const withdraw = stories.find((s) => s.title === "Story: Withdraw")!;
    const reset = stories.find((s) => s.title === "Story: Reset")!;

    const exact = resolvePolyglotStoryTests(path.join(root, "tests/props.rs"), "cargo", stories);
    expect(exact?.get(reset.id)).toEqual(["prop_reset"]);
    expect(exact?.get(withdraw.id)).toEqual(["prop_withdraw"]);
    expect(exact?.get(deposit.id)).toEqual(["prop_deposit"]);
    expect(resolveCargoFileTarget(root, root, "", "tests/props.rs", [deposit], "spec").surgicalFns).toEqual(["prop_deposit"]);
    expect(resolveCargoFileTarget(root, root, "", "tests/props.rs", [withdraw], "spec").surgicalFns).toEqual(["prop_withdraw"]);
    expect(resolveCargoFileTarget(root, root, "", "tests/props.rs", [reset], "spec").surgicalFns).toEqual(["prop_reset"]);

    expect(resolveCargoFileTarget(root, root, "", "tests/inline_and_multi.rs", [deposit], "spec").surgicalFns).toEqual(["prop_inline_deposit"]);
    expect(resolveCargoFileTarget(root, root, "", "tests/inline_and_multi.rs", [withdraw], "spec").surgicalFns).toBeUndefined();

    expect(resolveCargoFileTarget(root, root, "", "tests/attrs_edge.rs", [deposit], "spec").surgicalFns).toEqual(["test_multiline_outer_attr"]);
    expect(resolveCargoFileTarget(root, root, "", "tests/attrs_edge.rs", [reset], "spec").surgicalFns).toEqual(["prop_inline_inner_attr"]);
  });

  it.skipIf(!hasPytest)("maps decorated pytest methods and repeated names to exact class node IDs", async () => {
    const root = makeProject({
      "pyproject.toml": '[project]\nname = "moves"\nversion = "0.1.0"\n',
      "spec/index.md": "# Moves\n\n## Story: Start\n\nStart game.\n\n## Story: Stop\n\nStop game.\n",
      "tests/test_moves.py": [
        "import pytest",
        "class TestStart:",
        '    @pytest.mark.parametrize("x", [1, 2])',
        "    def test_action(",
        "        self, x,",
        "    ):",
        `        # ${cite("spec/index.md", "Story: Start")}`,
        "        assert x > 0",
        "class TestStop:",
        "    def test_action(self):",
        `        # ${cite("spec/index.md", "Story: Stop")}`,
        "        assert 1 == 2",
      ].join("\n"),
    });
    const stories = discoverStories(root);
    const mapping = resolvePolyglotStoryTests(path.join(root, "tests/test_moves.py"), "pytest", stories);
    expect(mapping?.get(stories[0]!.id)).toEqual(["TestStart::test_action"]);
    expect(mapping?.get(stories[1]!.id)).toEqual(["TestStop::test_action"]);
    await checkDistinctActions(root, stories);
  }, 60_000);

  it.skipIf(!hasPytest)("reruns pytest after a custom profile changes to setup-only", async () => {
    const root = makeProject({
      "spec/index.md": "# Demo\n\n## Story: Add\n\nAdd.\n",
      "src/calc.py": "def add(n): return n + 1\n",
      "tests/test_calc.py": 'from src.calc import add\n# spec/index.md, "Story: Add"\ndef test_add(): assert add(1) == 2\n',
    });
    const run = async (option: string) => {
      fs.writeFileSync(path.join(root, "custom profile.ini"), "[pytest]\naddopts = " + option + "\n");
      let report = "";
      const code = await runQaCommand(["run", "--changed", "--json"], root, {
        stdout: (s) => { report += s; }, stderr: () => {},
      });
      return { code, ...JSON.parse(report) };
    };
    try {
      vi.stubEnv("PYTEST_ADDOPTS", '-c "custom profile.ini"');
      expect(await run("-q")).toMatchObject({ code: 0, skipped: false, recorded: [{ status: "pass" }] });
      settleIndex(root);
      expect(await run("--setup-only")).toMatchObject({
        code: 1, skipped: false, recorded: [{ status: "fail", note: expect.stringContaining("passing call for test_add") }],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it.skipIf(!hasPytest)("reruns a chained pytest plugin assignment after its fixture changes", async () => {
    const root = makeProject({
      "spec/index.md": "# Demo\n\n## Story: Add\n\nAdd.\n",
      "src/calc.py": "def add(n): return n + 1\n",
      "tests/test_calc.py": [
        "from src.calc import add",
        'alias = pytest_plugins = ["calc_fixtures"]',
        '# spec/index.md, "Story: Add"',
        "def test_add(value): assert add(value) == 2",
      ].join("\n"),
    });
    const run = async (value: number) => {
      fs.writeFileSync(path.join(root, "calc_fixtures.py"), `import pytest\n@pytest.fixture\ndef value(): return ${value}\n`);
      let report = "";
      const code = await runQaCommand(["run", "--changed", "--json"], root, {
        stdout: (s) => { report += s; }, stderr: () => {},
      });
      expect(JSON.parse(report)).toMatchObject({ skipped: false, recorded: [{ status: code ? "fail" : "pass" }] });
      return code;
    };
    expect(await run(1)).toBe(0);
    settleIndex(root);
    expect(await run(2)).toBe(1);
  }, 60_000);

  it.skipIf(!hasPytest)("rejects a skipped pytest parameter beside a pass while preserving an unrelated story", async () => {
    const root = makeProject({
      "spec/index.md": "# Demo\n\n## Story: Read\n\nRead.\n\n## Story: Add\n\nAdd.\n",
      "src/task.py": "def add(n): return n + 1\n",
      "tests/test_task.py": [
        "import pytest",
        "from src.task import add",
        '# spec/index.md, "Story: Read"',
        "def test_read(): assert add(0) == 1",
        '# spec/index.md, "Story: Add"',
        "@pytest.mark.parametrize('value', [1, 2])",
        "def test_add(value):",
        "    if value == 2: pytest.skip('not exercised')",
        "    assert add(value) == 2",
      ].join("\n"),
    });
    const check = async (selection: string[], failure?: string) => {
      let report = "";
      const code = await runQaCommand(["run", "--json", ...selection], root, {
        stdout: (s) => { report += s; }, stderr: () => {},
      });
      expect(code, report).toBe(failure ? 1 : 0);
      expect(JSON.parse(report).recorded).toMatchObject([
        { status: "pass" },
        ...(failure ? [{ status: "fail", note: expect.stringContaining(failure) }] : []),
      ]);
    };
    await check(["--all"], "test_add");
    const previous = process.env.PYTEST_ADDOPTS;
    try {
      process.env.PYTEST_ADDOPTS = "--deselect=tests/test_task.py::test_add[2]";
      await check(["--all", "--no-cache"], "pytest deselected test_add[2]");
      expect(planQa(root, { changed: true }).selectedStories.map((entry) => entry.story.title)).toEqual(["Story: Add"]);
      await check(["--story", "Read", "--no-cache"]);
      process.env.PYTEST_ADDOPTS = "--setup-only";
      let setup = "";
      const code = await runQaCommand(["run", "--story", "Add", "--json"], root, {
        stdout: (s) => { setup += s; }, stderr: () => {},
      });
      expect(code, setup).toBe(1);
      expect(JSON.parse(setup).recorded).toMatchObject([
        { status: "fail", note: expect.stringContaining("pytest did not confirm a passing call for test_add[1]") },
      ]);
    } finally {
      if (previous === undefined) delete process.env.PYTEST_ADDOPTS;
      else process.env.PYTEST_ADDOPTS = previous;
    }
  }, 60_000);

  it.skipIf(!hasPytest)("fails when all pytest tests are skipped and uses exact node IDs without prefix collisions", async () => {
    const root = makeProject({
      "pyproject.toml": '[project]\nname = "exact"\nversion = "0.1.0"\n',
      "spec/index.md": [
        "# Exact",
        "",
        "## Story: Foo only",
        "Runs only test_foo.",
        "",
        "## Story: Foo bar",
        "Fails if accidentally selected.",
        "",
        "## Story: Always skipped",
        "Skipped test must fail QA.",
        "",
        "## Story: Incomplete",
        "Both actions must run.",
      ].join("\n"),
      "src/exact.py": "def count(): return 1\n",
      "tests/test_exact.py": [
        "import pytest",
        "from src.exact import count",
        "",
        `# ${cite("spec/index.md", "Story: Foo only")}`,
        "def test_foo():",
        "    assert count() == 1",
        "",
        `# ${cite("spec/index.md", "Story: Foo bar")}`,
        "def test_foo_bar():",
        "    assert False",
      ].join("\n"),
      "tests/test_incomplete.py": [
        "import pytest",
        "from src.exact import count",
        `# ${cite("spec/index.md", "Story: Incomplete")}`,
        "def test_ran():",
        "    assert count() == 1",
        `# ${cite("spec/index.md", "Story: Incomplete")}`,
        "def test_absent():",
        "    if count(): pytest.skip('disabled at run time')",
        "    assert count() == 2",
      ].join("\n"),
      "tests/test_skipped.py": [
        "import pytest",
        "",
        `# ${cite("spec/index.md", "Story: Always skipped")}`,
        '@pytest.mark.skip(reason="not ready")',
        "def test_all_skipped():",
        "    assert True",
      ].join("\n"),
    });

    let exactOut = "";
    const exactCode = await runQaCommand(
      ["run", "--story", "Foo only", "--json"],
      root,
      { stdout: (s) => { exactOut += s; }, stderr: () => {} },
    );
    expect(exactCode).toBe(0);
    expect((JSON.parse(exactOut) as { ok: boolean }).ok).toBe(true);

    let partial = "";
    expect(await runQaCommand(["run", "--story", "Incomplete", "--json"], root,
      { stdout: (s) => { partial += s; }, stderr: () => {} })).toBe(1);
    expect(JSON.parse(partial).recorded[0].note).toContain("test_absent");

    let skipOut = "";
    const skipCode = await runQaCommand(
      ["run", "--story", "Always skipped", "--json"],
      root,
      { stdout: (s) => { skipOut += s; }, stderr: () => {} },
    );
    expect(skipCode).not.toBe(0);
    expect((JSON.parse(skipOut) as { ok: boolean }).ok).toBe(false);
  }, 60_000);
});
