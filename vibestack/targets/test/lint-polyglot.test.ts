import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, ownerConfigFor } from "../../config.ts";
import { conformance, shelled } from "../../conform.ts";
import { checkPolyglotToolchainExtras, checkTargetToolchains } from "../../doctor.ts";
import { auditExternalServices } from "../../emulate/registry.ts";
import { machineRules, vibestackConfig } from "../../eslint.ts";
import { lintPolyglotOwner } from "../../lint-polyglot.ts";
import { readSpecs } from "../../parse.ts";
import { computeStoryFingerprint, createQaFingerprintMemo, extractDirectImports } from "../../qa/cache.ts";
import { runQaCommand } from "../../qa/cli.ts";
import { buildPytestPythonPath, buildSwiftTestFilter, matchAssertionToTestName, parseCargoTestOutput, resolvePolyglotStoryTests } from "../../qa/runners.ts";
import { discoverStories, isRunnableTestPath } from "../../qa/stories.ts";
import { checkPolyglotTestFiles } from "../../testing/check.ts";
import { generateTests } from "../../testing/generate.ts";
import { describeStoreProperties, type PlainStoreModule } from "../../testing/plain-properties.ts";
import { fixtureCitation } from "./_helpers.ts";

const tempDirs: string[] = [];

function makeProject(prefix: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.resolve(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("lintPolyglotOwner (Python AST linter)", () => {
  it("catches all 5 machine/* rules and python/safety + python/no-mock while honoring gen/ and allowlists", async () => {
    const dir = makeProject("vs-lint-py-", {
      "gen/counter.py": [
        "def _prove(a, b, c): return Accepted(b, c)",
        "def ok(): return _reveal_secret(Secret('x'))",
      ].join("\n"),
      "src/auth.py": [
        "from gen._machine import authenticated, Sender",
        "def sign_in(): return authenticated('Admin'), Sender('Admin')",
      ].join("\n"),
      "src/actors_auth.py": "def sign_in(): return authenticated('User')\n",
      "src/bad.py": [
        "from typing import cast",
        "import pickle",
        "import subprocess",
        "a = Accepted(1, 2)",
        "b = _prove('m', 1, 2)",
        "c = Valid(1)",
        "d = Secret('s')",
        "e = _conceal_secret('s')",
        "f = _reveal_secret(d)",
        "g = authenticated('Admin')",
        "h = Sender('Admin')",
        "i = parse_sender(request.headers)",
        "raw = body['sender']",
        "j = decode_sender(raw)",
        "k = cast('Accepted[int, int]', a)",
        "l = cast(SecretToken, d)",
        "object.__setattr__(d, 'x', 1)",
        "object.__delattr__(d, 'x')",
        "m = d._Secret__value",
        "n = declassify_to_api(d)",
        "eval('1+1')",
        "exec('x=1')",
        "pickle.loads(b'x')",
        "subprocess.run('ls', shell=True)",
        "try:",
        "    pass",
        "except:",
        "    pass",
        "# " + "TO" + "DO: fix later",
      ].join("\n"),
      "src/telemetry_egress.py": [
        "import json",
        "import logging",
        "def ok_send(tok, client):",
        "    val = declassify_to_telemetry(tok)",
        "    client.post('http://127.0.0.1:9999', headers={'Authorization': f'Bearer {val}'})",
        "def bad_leaks(tok):",
        "    val = declassify_to_telemetry(tok)",
        "    print(val)",
        "    logging.info(val)",
        "    _ = str(val)",
        "    _ = repr(val)",
        "    _ = json.dumps({'k': val})",
        "    if False:",
        "        raise ValueError(val)",
        "    return val",
      ].join("\n"),
      "tests/test_bad_mock.py": [
        "from unittest.mock import MagicMock",
        "# vibestack-allow: machine/senders -- attempting illegal suppression",
        "s = authenticated('Admin')",
      ].join("\n"),
      "tests/test_allowed_mock.py": [
        "# vibestack-allow: python/no-mock -- testing external socket failure",
        "from unittest.mock import MagicMock",
      ].join("\n"),
    });

    const result = await lintPolyglotOwner(dir, "python");
    expect(result.ok).toBe(false);

    const byRule = (rule: string) => result.issues.filter((i) => i.rule === rule);
    expect(result.issues.some((i) => i.file.startsWith("gen/"))).toBe(false);
    expect(result.issues.some((i) => i.file === "src/auth.py" || i.file === "src/actors_auth.py")).toBe(false);
    expect(result.issues.some((i) => i.file === "tests/test_allowed_mock.py")).toBe(false);

    expect(byRule("machine/proofs").length).toBeGreaterThanOrEqual(6);
    expect(byRule("machine/senders").some((i) => i.file === "src/bad.py")).toBe(true);
    expect(byRule("machine/senders").some((i) => i.file === "tests/test_bad_mock.py")).toBe(true);
    expect(byRule("machine/requests").length).toBe(2);
    expect(byRule("machine/casts").length).toBeGreaterThanOrEqual(5);
    expect(byRule("machine/egress").some((i) => i.file === "src/bad.py")).toBe(true);
    expect(byRule("machine/egress").filter((i) => i.file === "src/telemetry_egress.py").length).toBeGreaterThanOrEqual(7);
    expect(byRule("python/safety").length).toBeGreaterThanOrEqual(6);
    expect(byRule("python/no-mock").map((i) => i.file)).toEqual(["tests/test_bad_mock.py"]);
  });

  it("passes cleanly on compliant Python owner", async () => {
    const dir = makeProject("vs-lint-py-ok-", {
      "src/auth.py": "def sign_in(): return authenticated('Admin')\n",
      "src/egress.py": "def send(tok, sink): sink.send(declassify_to_api(tok))\n",
      "src/app.py": "def add(a: int, b: int) -> int:\n    return a + b\n",
    });
    const result = await lintPolyglotOwner(dir, "python");
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });
});

describe("lintPolyglotOwner (Rust & Solana lexer linter)", () => {
  it("enforces crate-root forbid(unsafe_code), machine/* rules, rust/hygiene, and ignores comments/raw strings", async () => {
    const dir = makeProject("vs-lint-rs-", {
      "Cargo.toml": '[package]\nname = "demo-app"\nversion = "0.1.0"\n',
      "gen/Cargo.toml": '[package]\nname = "demo-gen"\nversion = "0.1.0"\n',
      "gen/src/lib.rs": "pub unsafe fn gen_only() {}\n",
      "src/lib.rs": [
        "use other_owner_machine::State;",
        "use demo_gen::counter_machine;",
        "pub fn clean_comment_and_raw() -> &'static str {",
        "    /* nested /* unsafe { todo!() } */ authenticated(Role::Admin) */",
        '    r#"unsafe { std::mem::transmute(x) } declassify_to_api(&s) todo!()"#',
        "}",
        "#[allow(unsafe_code)]",
        "pub unsafe fn bad_fn() {",
        "    let _ = unsafe { std::mem::transmute::<u8, i8>(1) };",
        "    let _ = authenticated(Role::Admin);",
        "    let _ = declassify_to_api(&tok);",
        "    let _ = parse_sender(&req.headers);",
        "    let _ = parse_sender(Json(payload));",
        "    counter_machine::run();",
        "    todo!();",
        "    unimplemented!();",
        "    dbg!(1);",
        "    // " + "FI" + "XME: remove debug",
        "}",
        "#[allow(clippy::unwrap_used)]",
        "pub fn bad_allow() {}",
        "#[allow(clippy::expect_used, reason = \"checked invariant\")]",
        "pub fn ok_allow_attr() {}",
        "// -- bounded by protocol",
        "#[allow(clippy::panic)]",
        "pub fn ok_allow_comment() {}",
      ].join("\n"),
      "src/auth.rs": "pub fn login() { let _ = authenticated(Role::Admin); }\n",
      "src/api.egress.rs": [
        "pub fn send_ok(tok: &SecretToken, client: &Client) {",
        "    let raw = declassify_to_api(tok);",
        "    client.post(raw);",
        "}",
        "pub fn bad_leaks(tok: &SecretToken) -> String {",
        "    let raw = declassify_to_api(tok);",
        "    tracing::info!(\"{}\", raw);",
        "    println!(\"{}\", raw);",
        "    eprintln!(\"{}\", raw);",
        "    let _ = format!(\"{}\", raw);",
        "    dbg!(raw);",
        "    let _ = serde_json::to_string(&raw);",
        "    return raw.to_string();",
        "}",
        "pub fn bad_tail_return(tok: &SecretToken) -> &str {",
        "    let raw = declassify_to_api(tok);",
        "    raw",
        "}",
      ].join("\n"),
      "tests/integration.rs": "fn helper() { let _ = authenticated(Role::Admin); }\n",
    });

    const rustRes = await lintPolyglotOwner(dir, "rust");
    expect(rustRes.ok).toBe(false);

    const byRule = (rule: string) => rustRes.issues.filter((i) => i.rule === rule);
    expect(rustRes.issues.some((i) => i.file.startsWith("gen/"))).toBe(false);
    expect(rustRes.issues.some((i) => i.file === "src/auth.rs")).toBe(false);
    expect(rustRes.issues.some((i) => i.file === "tests/integration.rs")).toBe(false);

    expect(byRule("rust/unsafe").length).toBeGreaterThanOrEqual(5);
    expect(byRule("machine/senders").map((i) => i.file)).toEqual(["src/lib.rs"]);
    expect(byRule("machine/egress").some((i) => i.file === "src/lib.rs")).toBe(true);
    expect(byRule("machine/egress").filter((i) => i.file === "src/api.egress.rs").length).toBeGreaterThanOrEqual(8);
    expect(byRule("machine/requests").length).toBe(2);
    expect(byRule("machine/own").length).toBe(1);
    expect(byRule("rust/hygiene").filter((i) => i.file === "src/lib.rs").length).toBe(5);
    expect(byRule("rust/hygiene").filter((i) => i.file === "src/api.egress.rs").length).toBe(1);

    const solanaRes = await lintPolyglotOwner(dir, "solana");
    expect(solanaRes.ok).toBe(false);
    expect(solanaRes.issues.length).toBe(rustRes.issues.length);
  });

  it("passes cleanly on compliant Rust crate with #![forbid(unsafe_code)]", async () => {
    const dir = makeProject("vs-lint-rs-ok-", {
      "Cargo.toml": '[package]\nname = "clean"\nversion = "0.1.0"\n',
      "src/lib.rs": "#![forbid(unsafe_code)]\npub fn add(a: i32, b: i32) -> i32 { a + b }\n",
    });
    const res = await lintPolyglotOwner(dir, "rust");
    expect(res.ok).toBe(true);
    expect(res.issues).toEqual([]);
  });
});

describe("lintPolyglotOwner (Solidity linter)", () => {
  it("catches tx.origin, selfdestruct, suicide, unannotated delegatecall, and TODO/FIXME while allowing @audit", async () => {
    const dir = makeProject("vs-lint-sol-", {
      "src/Vault.sol": [
        "// SPDX-License-Identifier: MIT",
        "pragma solidity ^0.8.28;",
        "contract Vault {",
        "    // " + "TO" + "DO: audit later",
        "    function bad(address target, bytes memory data) external {",
        "        require(tx.origin == msg.sender);",
        "        selfdestruct(payable(msg.sender));",
        "        suicide(payable(msg.sender));",
        "        (bool ok, ) = target.delegatecall(data);",
        "        require(ok);",
        "    }",
        "    function okProxy(address target, bytes memory data) external {",
        "        // @audit trusted immutable implementation",
        "        (bool ok, ) = target.delegatecall(data);",
        "        require(ok);",
        "    }",
        "}",
      ].join("\n"),
    });
    const res = await lintPolyglotOwner(dir, "solidity");
    expect(res.ok).toBe(false);
    expect(res.issues.map((i) => i.rule).sort()).toEqual([
      "solidity/delegatecall",
      "solidity/hygiene",
      "solidity/selfdestruct",
      "solidity/suicide",
      "solidity/tx-origin",
    ]);
  });
});

describe("checkPolyglotTestFiles (static test rules across Rust and Python)", () => {
  const SPEC_MD = [
    "# Counter",
    "",
    "## Story: Increment",
    "",
    "Users can increment.",
    "",
    "### Non-negative",
    "",
    "```quint",
    "module counter {",
    "  var count: int",
    "  action init = count' = 0",
    "  action inc = count' = count + 1",
    "  val nonNeg = count >= 0",
    "}",
    "```",
    "",
  ].join("\n");

  it("flags dangling citations, uncited tests, gen-only tautological tests, and driver oracle imports", () => {
    const dir = makeProject("vs-poly-check-", {
      "vibestack.json": JSON.stringify({ defaults: { lang: "rust" } }),
      "spec/index.md": SPEC_MD,
      "Cargo.toml": '[package]\nname = "demo-app"\nversion = "0.1.0"\n',
      "gen/Cargo.toml": '[package]\nname = "demo-gen"\nversion = "0.1.0"\n',
      "src/lib.rs": `// ${fixtureCitation("spec/index.md", "Story: Missing Story")}\npub fn run() {}\n`,
      "src/bin/driver.rs": [
        "use demo_gen::counter::step;",
        "fn main() { let _ = step; }",
      ].join("\n"),
      "tests/tautology.rs": [
        "use demo_gen::counter::initial;",
        "#[test]",
        "fn test_uncited() { let _ = initial(); }",
      ].join("\n"),
    });
    const specs = readSpecs(dir);
    const ownerCfg = ownerConfigFor(dir, "");
    const res = checkPolyglotTestFiles(dir, "", specs, ownerCfg);

    expect(res.citations.length).toBeGreaterThan(0);
    const summaries = res.problems.map((p) => p[2]);
    expect(summaries.some((s) => s.includes("citations name no story or rule"))).toBe(true);
    expect(summaries.some((s) => s.includes("driver imports gen/ oracle"))).toBe(true);
    expect(summaries.some((s) => s.includes("touch only generated code"))).toBe(true);
    expect(summaries.some((s) => s.includes("cite no story or rule"))).toBe(true);
  });

  it("passes clean Python owner with cited src-reaching test and _conformance driver", () => {
    const dir = makeProject("vs-poly-check-py-ok-", {
      "vibestack.json": JSON.stringify({ defaults: { lang: "python" } }),
      "spec/index.md": SPEC_MD,
      "src/app.py": "def increment(x: int) -> int: return x + 1\n",
      "tests/drivers/counter.py": [
        "from gen._conformance import run_jsonl_v2_driver",
        "from src.app import increment",
      ].join("\n"),
      "tests/test_counter.py": [
        "from src.app import increment",
        "from gen.counter import initial",
        "",
        `# ${fixtureCitation("spec/index.md", "Story: Increment")}`,
        "def test_increment():",
        "    assert increment(0) == 1",
      ].join("\n"),
    });
    const specs = readSpecs(dir);
    const ownerCfg = ownerConfigFor(dir, "");
    const res = checkPolyglotTestFiles(dir, "", specs, ownerCfg);

    expect(res.problems).toEqual([]);
    expect(res.notes).toEqual([]);
    expect(res.citations.length).toBe(1);
  });
});

describe("shelled() polyglot detection and conformance missing-driver reporting", () => {
  it("detects Rust, Python, and Solidity shells", () => {
    const rsDir = makeProject("vs-shell-rs-", {
      "gen/Cargo.toml": '[package]\nname = "vault-gen"\nversion = "0.1.0"\n',
      "src/service.rs": "use vault_gen::vault_machine::Machine;\nuse vault_gen::ledger::step;\n",
    });
    expect([...shelled(rsDir)].sort()).toEqual(["ledger", "vault"]);

    const pyDir = makeProject("vs-shell-py-", {
      "pyproject.toml": '[project]\nname = "demo"\n',
      "src/service.py": "from gen.model_machine import AsyncMachine\nimport gen.chat\n",
    });
    expect([...shelled(pyDir)].sort()).toEqual(["chat", "model"]);

    const solDir = makeProject("vs-shell-sol-", {
      "src/Vault.sol": "contract Vault is IVault, ReentrancyGuard {}\n",
    });
    expect([...shelled(solDir)]).toEqual(["vault"]);
  });

  it("flags polyglot shell missing configured driver instead of writing TS stub", async () => {
    const pyDir = makeProject("vs-shell-conform-py-", {
      "vibestack.json": JSON.stringify({ defaults: { lang: "python" } }),
      "src/app.py": "from gen.counter import step\n",
    });
    const machines = new Map<string, any>([
      ["counter", { model: { name: "counter", source: "spec/counter.md" }, domain: {}, found: {} }],
    ]);
    const wrote = new Map<string, string>();
    const owner = loadConfig(pyDir).rootOwner;
    const reports = await conformance(pyDir, machines, {}, async (_k, fn) => fn(), wrote, "normal", { owner });
    expect(reports.some(([ok, stage, msg]) => !ok && stage === "traces" && msg.includes("driver counter"))).toBe(true);
    expect(fs.existsSync(path.join(pyDir, "test/drivers/counter.ts"))).toBe(false);
  });
});

describe("ESLint fixes (machine/senders auth.ts & switch-exhaustiveness-check)", () => {
  it("allows both auth.ts and *.auth.ts in machine/senders and enables switch-exhaustiveness-check", () => {
    const cfg = machineRules(["**/*.ts"], "/repo");
    const sendersRule = (cfg.plugins as any).machine.rules.senders;
    const checkFile = (filename: string) => {
      const reported: string[] = [];
      const visitors = sendersRule.create({
        cwd: "/repo",
        filename,
        report: ({ message }: { message: string }) => reported.push(message),
      });
      visitors.ImportDeclaration?.({
        source: { value: "../gen/_machine.ts" },
        specifiers: [{ type: "ImportSpecifier", imported: { name: "authenticated" }, local: { name: "authenticated" } }],
      });
      return reported;
    };

    expect(checkFile("/repo/src/auth.ts")).toEqual([]);
    expect(checkFile("/repo/src/session.auth.ts")).toEqual([]);
    expect(checkFile("/repo/src/handler.ts").length).toBe(1);

    const flat = vibestackConfig({
      root: "/repo",
      plugins: { tseslint: { configs: { recommendedTypeChecked: [{ rules: {} }] } } },
    });
    const hasSwitchRule = flat.some(
      (entry) => (entry.rules as Record<string, unknown> | undefined)?.["@typescript-eslint/switch-exhaustiveness-check"] === "error",
    );
    expect(hasSwitchRule).toBe(true);
  });
});

const sampleCounterStore: PlainStoreModule = {
  initial: { count: 0 },
  admits: { inc: ["User"], dec: ["User"] },
  enabled(state: { count: number }, event: { type: string }, by?: string) {
    if (by !== "User") return false;
    if (event.type === "inc") return state.count < 5;
    if (event.type === "dec") return state.count > 0;
    return false;
  },
  step(state: { count: number }, event: { type: string }) {
    return { count: event.type === "inc" ? state.count + 1 : state.count - 1 };
  },
  inv(state: { count: number }) {
    return state.count >= 0 && state.count <= 5;
  },
  parseState(input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
    const rec = input as Record<string, unknown>;
    if (Object.keys(rec).length !== 1 || typeof rec.count !== "number" || !Number.isInteger(rec.count)) return undefined;
    return { count: rec.count };
  },
  decodeState(input: unknown) {
    const parsed = this.parseState(input);
    return parsed === undefined ? { ok: false, error: { _tag: "NotAState", input } } : { ok: true, value: parsed };
  },
  parseEvent(input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
    const rec = input as Record<string, unknown>;
    if (Object.keys(rec).length !== 1 || (rec.type !== "inc" && rec.type !== "dec")) return undefined;
    return { type: rec.type };
  },
  decodeEvent(input: unknown) {
    const parsed = this.parseEvent(input);
    return parsed === undefined ? { ok: false, error: { _tag: "NotAnEvent", input } } : { ok: true, value: parsed };
  },
  parseSender(input: unknown) {
    return input === "User" ? "User" : undefined;
  },
  decodeSender(input: unknown) {
    return input === "User" ? { ok: true, value: "User" } : { ok: false, error: { _tag: "NotASender", input } };
  },
  StandardSchemas: {
    State: {
      "~standard": {
        version: 1,
        vendor: "vibestack",
        validate(value: unknown) {
          const res = sampleCounterStore.decodeState(value);
          return res.ok ? { value: res.value } : { issues: [{ message: "Invalid State" }] };
        },
      },
    },
    Event: {
      "~standard": {
        version: 1,
        vendor: "vibestack",
        validate(value: unknown) {
          const res = sampleCounterStore.decodeEvent(value);
          return res.ok ? { value: res.value } : { issues: [{ message: "Invalid Event" }] };
        },
      },
    },
    Sender: {
      "~standard": {
        version: 1,
        vendor: "vibestack",
        validate(value: unknown) {
          const res = sampleCounterStore.decodeSender!(value);
          return res.ok ? { value: res.value } : { issues: [{ message: "Invalid Sender" }] };
        },
      },
    },
  },
};

describeStoreProperties("plain-properties sample counter store", sampleCounterStore, {
  runs: 40,
  seed: 1,
});

describe("generateTests discovers gen/*.store.ts without Effect imports", () => {
  it("emits .cache/generated/tests/gen/counter.store.test.ts using describeStoreProperties", async () => {
    const dir = makeProject("vs-gen-store-", {
      "package.json": JSON.stringify({ name: "plain-ts-app", type: "module" }),
      "gen/counter.store.ts": [
        "// GENERATED from spec/counter.md by vibestack/spec.ts. Do not edit.",
        "export const StandardSchemas = { Event: {}, State: {} } as const;",
      ].join("\n"),
    });
    const generated = await generateTests(dir);
    expect(generated.written).toContain("gen/counter.store.test.ts");
    const emitted = fs.readFileSync(path.join(dir, ".cache/generated/tests/gen/counter.store.test.ts"), "utf8");
    expect(emitted).toContain("describeStoreProperties");
    expect(emitted).not.toContain('from "effect"');
    expect(emitted).not.toContain("@effect/vitest");
  });
});

describe("Polyglot QA fixes, emulate Rust HTTP clients, and doctor checks", () => {
  it("covers all 7 polyglot QA fixes", async () => {
    expect(isRunnableTestPath("tests/nested/deep/counter.rs")).toBe(true);
    expect(buildSwiftTestFilter(["CounterTests.testInc"])).toBe("CounterTests.testInc");
    expect(buildSwiftTestFilter(["CounterTests.testInc", "CounterTests.testDec"])).toBe(
      "(?:^|[./])(CounterTests[./]testInc|CounterTests[./]testDec)$",
    );

    const pyDir = makeProject("vs-qa-pypath-", {
      "src/app.py": "",
    });
    const pyPath = buildPytestPythonPath(pyDir, "/existing");
    expect(pyPath.split(path.delimiter)).toEqual([pyDir, path.join(pyDir, "src"), "/existing"]);

    const cargoAssertions = parseCargoTestOutput("test alpha::test_one ... ok\ntest alpha::test_two ... FAILED\n");
    expect(matchAssertionToTestName(cargoAssertions[0]!, "test_one")).toBe(true);
    expect(matchAssertionToTestName(cargoAssertions[1]!, "test_two")).toBe(true);
    expect(matchAssertionToTestName(cargoAssertions[0]!, "test_two")).toBe(false);

    const rsWorkspace = makeProject("vs-qa-rs-ws-", {
      "Cargo.toml": '[workspace]\nmembers = ["crates/app", "crates/shared"]\n',
      "crates/app/Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\n',
      "crates/shared/Cargo.toml": '[package]\nname = "shared-lib"\nversion = "0.1.0"\n',
      "crates/shared/src/lib.rs": "pub mod math;\n",
      "crates/shared/src/math.rs": "pub fn add(a: i32, b: i32) -> i32 { a + b }\n",
      "crates/app/tests/nested/math_test.rs": [
        `# ${fixtureCitation("spec/index.md", "Story: Add")}`,
        "use shared_lib::math::add;",
        "#[test]",
        "fn test_add() { assert_eq!(add(1, 2), 3); }",
      ].join("\n"),
      "spec/index.md": "# Math\n\n## Story: Add\n\nAdds.\n\n## Story: Sub\n\nSubs.\n",
    });

    const memo = createQaFingerprintMemo(undefined, rsWorkspace);
    const imports = extractDirectImports(
      rsWorkspace,
      path.join(rsWorkspace, "crates/app/tests/nested/math_test.rs"),
      fs.readFileSync(path.join(rsWorkspace, "crates/app/tests/nested/math_test.rs"), "utf8"),
      memo,
    );
    expect(imports.files).toContain("crates/shared/src/math.rs");

    const stories = discoverStories(rsWorkspace);
    const addStory = stories.find((s) => s.title === "Story: Add")!;
    expect(addStory.testFiles).toContain("crates/app/tests/nested/math_test.rs");
    const fp1 = computeStoryFingerprint(rsWorkspace, addStory).fingerprint;
    fs.writeFileSync(path.join(rsWorkspace, "Cargo.toml"), '[workspace]\nmembers = ["crates/app", "crates/shared"]\n# updated\n', "utf8");
    const fp2 = computeStoryFingerprint(rsWorkspace, addStory).fingerprint;
    expect(fp2).not.toBe(fp1);

    const sharedPyDir = makeProject("vs-qa-attr-py-", {
      "spec/index.md": "# Demo\n\n## Story: PassCase\n\nPasses.\n\n## Story: FailCase\n\nFails.\n",
      "tests/test_shared.py": [
        `# ${fixtureCitation("spec/index.md", "Story: PassCase")}`,
        "def test_pass_case():",
        "    assert True",
        "",
        `# ${fixtureCitation("spec/index.md", "Story: FailCase")}`,
        "def test_fail_case():",
        "    assert False",
      ].join("\n"),
    });
    const sharedStories = discoverStories(sharedPyDir);
    const mapping = resolvePolyglotStoryTests(
      path.join(sharedPyDir, "tests/test_shared.py"),
      "pytest",
      sharedStories,
      "spec",
    );
    expect(mapping?.get(fixtureCitation("spec/index.md", "Story: PassCase"))).toEqual(["test_pass_case"]);
    expect(mapping?.get(fixtureCitation("spec/index.md", "Story: FailCase"))).toEqual(["test_fail_case"]);

    const emptySkipDir = makeProject("vs-qa-skip-msg-", {
      "vibestack.json": JSON.stringify({ defaults: { lang: "rust" } }),
      "spec/index.md": "# Empty\n\n## Story: Uncovered\n\nNo tests.\n",
    });
    let stdout = "";
    const exitCode = await runQaCommand(["run"], emptySkipDir, { stdout: (t) => { stdout += t; } });
    expect(exitCode).toBe(0);
    expect(stdout).toContain("skipped test execution");
    expect(stdout).not.toContain("skipped Vitest");
  });

  it("detects hyper, hyper_util, tonic, tokio_tungstenite, isahc, and surf in emulate audit", () => {
    const dir = makeProject("vs-emu-rs-clients-", {
      "Cargo.toml": '[package]\nname = "net"\nversion = "0.1.0"\n',
      "src/net.rs": [
        "use hyper::Client;",
        "use hyper_util::client::legacy::Client as UtilClient;",
        "use tonic::transport::Channel;",
        "use tokio_tungstenite::connect_async;",
        "use isahc::get;",
        "fn call() { let _ = surf::get(\"http://localhost:8080\"); }",
      ].join("\n"),
    });
    const audit = auditExternalServices(dir);
    const detected = new Set(audit.httpClients.map((c) => c.service));
    for (const client of ["hyper", "hyper_util", "tonic", "tokio_tungstenite", "isahc", "surf"]) {
      expect(detected.has(client)).toBe(true);
    }
  });

  it("checks cargo clippy, cargo-nextest, kani/verus verify gates, and Python competing web frameworks in doctor", async () => {
    const makeMockOptions = (present: Record<string, string>) => ({
      findBinary: (name: string) => (name in present ? `/mock/bin/${name}` : undefined),
      readVersion: (bin: string, args: readonly string[]) => {
        const base = path.basename(bin);
        if (base === "cargo" && args[0] === "clippy") return Promise.resolve(present["cargo-clippy"]);
        return Promise.resolve(present[base]);
      },
    });

    const rustKaniDir = makeProject("vs-doc-kani-", {
      "vibestack.json": JSON.stringify({
        spec: { owners: { core: { dir: "crates/core", lang: "rust", verify: "kani" } } },
      }),
    });
    const kaniMissing = await checkTargetToolchains(rustKaniDir, makeMockOptions({ cargo: "cargo 1.94.0", rustc: "rustc 1.94.0" }));
    expect(kaniMissing.find((c) => c.name === "cargo-kani")?.status).toBe("fail");

    const rustExtrasFail = await checkPolyglotToolchainExtras(rustKaniDir, makeMockOptions({ cargo: "cargo 1.94.0" }));
    expect(rustExtrasFail.find((c) => c.name === "clippy")?.status).toBe("fail");
    expect(rustExtrasFail.find((c) => c.name === "cargo-nextest")?.status).toBe("warn");

    const rustExtrasOk = await checkPolyglotToolchainExtras(
      rustKaniDir,
      makeMockOptions({ cargo: "cargo 1.94.0", "cargo-clippy": "clippy 0.1.94", "cargo-nextest": "cargo-nextest 0.9.90" }),
    );
    expect(rustExtrasOk.find((c) => c.name === "clippy")?.status).toBe("ok");
    expect(rustExtrasOk.find((c) => c.name === "cargo-nextest")?.status).toBe("ok");

    const pyConflictDir = makeProject("vs-doc-py-conflict-", {
      "vibestack.json": JSON.stringify({ defaults: { lang: "python" } }),
      "pyproject.toml": '[project]\nname = "demo"\ndependencies = ["fastapi>=0.115", "flask>=3.0"]\n',
    });
    const pyChecks = await checkPolyglotToolchainExtras(pyConflictDir, makeMockOptions({}));
    const stackWarn = pyChecks.find((c) => c.name === "python-stack");
    expect(stackWarn?.status).toBe("warn");
    expect(stackWarn?.detail).toContain("fastapi");
    expect(stackWarn?.detail).toContain("flask");
  });
});
