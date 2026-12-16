import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, ownerConfigFor } from "../../config.ts";
import { conformance, shelled } from "../../conform.ts";
import { checkPolyglotToolchainExtras, checkTargetToolchains } from "../../doctor.ts";
import { auditExternalServices } from "../../emulate/registry.ts";
import { machineRules, vibestackConfig } from "../../eslint.ts";
import { parseWorkspaceMemberDirs } from "../../gen/rust.ts";
import { auditCargoTomlLints, lintPolyglotOwner } from "../../lint-polyglot.ts";
import { readSpecs } from "../../parse.ts";
import { buildReplaySteps } from "../../pipeline.ts";
import { decodeCachedValue, encodeCachedValue } from "../../trace-values.ts";
import { computeStoryFingerprint, createQaFingerprintMemo, extractDirectImports } from "../../qa/cache.ts";
import { runQaCommand } from "../../qa/cli.ts";
import { buildPytestPythonPath, buildSwiftTestFilter, matchAssertionToTestName, parseCargoTestOutput, resolvePolyglotStoryTests } from "../../qa/runners.ts";
import { discoverStories, isRunnableTestPath } from "../../qa/stories.ts";
import { checkPolyglotTestFiles } from "../../testing/check.ts";
import { generateTests } from "../../testing/generate.ts";
import { describeStoreProperties, type PlainStoreModule } from "../../testing/plain-properties.ts";
import { discoverCargoWorkspaceMembers } from "../../util.ts";
import { resolveKaniTargetInvocations } from "../rust.ts";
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
      "gen/order_machine.py": "class Machine: pass\n",
      "src/auth.py": "def sign_in(): return authenticated('Admin')\n",
      "src/egress.py": "def send(tok, sink): sink.send(declassify_to_api(tok))\n",
      "src/app.py": [
        "import yaml",
        "from gen.order_machine import Machine",
        "def add(a: int, b: int) -> int:",
        "    return a + b",
        "def parse_yaml(text: str):",
        "    return yaml.load(text, Loader=yaml.SafeLoader)",
      ].join("\n"),
    });
    const result = await lintPolyglotOwner(dir, "python");
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it("enforces Python machine/own and extended python/safety rules (os.system, yaml.load, marshal.loads, ctypes)", async () => {
    const dir = makeProject("vs-lint-py-ext-", {
      "gen/order_machine.py": "class Machine: pass\n",
      "src/violations.py": [
        "import ctypes",
        "import marshal",
        "import os",
        "import yaml",
        "from other_owner.gen.billing_machine import Machine as BillingMachine",
        "from gen import foreign_machine",
        "import remote_machine",
        "os.system('echo hi')",
        "yaml.load('a: 1')",
        "marshal.loads(b'x')",
        "ctypes.memmove(0, 0, 1)",
        "ctypes.CDLL('libc.so.6')",
      ].join("\n"),
    });
    const result = await lintPolyglotOwner(dir, "python");
    expect(result.ok).toBe(false);
    const ownIssues = result.issues.filter((i) => i.rule === "machine/own");
    expect(ownIssues.length).toBe(3);
    const safetyIssues = result.issues.filter((i) => i.rule === "python/safety");
    expect(safetyIssues.some((i) => i.message.includes("os.system"))).toBe(true);
    expect(safetyIssues.some((i) => i.message.includes("yaml.load"))).toBe(true);
    expect(safetyIssues.some((i) => i.message.includes("marshal.load"))).toBe(true);
    expect(safetyIssues.some((i) => i.message.includes("ctypes"))).toBe(true);
  });

  it("guards dataclasses.replace, __new__, __dict__, shelve/dynamic imports, and expanded egress sinks without false positives on os.replace", async () => {
    const dir = makeProject("vs-lint-py-wave2-", {
      "src/ok_checkpoint.py": [
        "import dataclasses",
        "import os",
        "from dataclasses import dataclass, replace",
        "",
        "@dataclass(frozen=True)",
        "class Config:",
        "    step: int",
        "",
        "def save(tmp: str, target: str, cfg: Config) -> Config:",
        "    os.replace(tmp, target)",
        "    _ = dataclasses.replace(cfg, step=cfg.step + 1)",
        "    return replace(cfg, step=2)",
        "",
        "class Plain:",
        "    pass",
        "",
        "def ok_plain():",
        "    p = object.__new__(Plain)",
        "    p.__dict__['x'] = 1",
        "    return p",
      ].join("\n"),
      "src/bad_sec.py": [
        "import dataclasses as dc",
        "from dataclasses import replace as dc_replace",
        "import importlib as il",
        "from importlib import import_module as load_mod",
        "import shelve as sh",
        "from shelve import open as sopen",
        "",
        "def bad_caps(tok: SecretToken, sender: Sender, acc: Accepted, val: ValidAmount):",
        "    _ = dc.replace(tok, value='x')",
        "    _ = dc_replace(acc, state=None)",
        "    _ = dc.replace(object(), _Secret__value='stolen')",
        "    _ = Accepted.__new__(Accepted)",
        "    _ = object.__new__(Secret)",
        "    _ = Sender.__new__(Sender)",
        "    _ = object.__new__(ValidAmount)",
        "    tok.__dict__['_Secret__value'] = 'leak'",
        "    sender.__dict__.update({'role': 'Admin'})",
        "    vars(val)['value'] = -1",
        "    sh.open('db')",
        "    sopen('db2')",
        "    __import__('os')",
        "    il.import_module('subprocess')",
        "    load_mod('ctypes')",
      ].join("\n"),
      "src/file_egress.py": [
        "from pathlib import Path",
        "import sys",
        "",
        "def bad_sinks(tok, fh):",
        "    raw = declassify_to_api(tok)",
        "    sys.stdout.write(raw)",
        "    sys.stderr.write(raw)",
        "    Path('out.txt').write_text(raw)",
        "    Path('out.bin').write_bytes(raw.encode())",
        "    fh.write(raw)",
      ].join("\n"),
    });

    const result = await lintPolyglotOwner(dir, "python");
    expect(result.ok).toBe(false);
    expect(result.issues.filter((i) => i.file === "src/ok_checkpoint.py")).toEqual([]);

    const badCasts = result.issues.filter((i) => i.file === "src/bad_sec.py" && i.rule === "machine/casts");
    expect(badCasts.filter((i) => i.message.includes("dataclasses.replace")).length).toBe(3);
    expect(badCasts.filter((i) => i.message.includes("__new__")).length).toBe(4);
    expect(badCasts.filter((i) => i.message.includes("__dict__")).length).toBe(3);

    const badSafety = result.issues.filter((i) => i.file === "src/bad_sec.py" && i.rule === "python/safety");
    expect(badSafety.filter((i) => i.message.includes("shelve.open")).length).toBe(2);
    expect(badSafety.filter((i) => i.message.includes("dynamic import")).length).toBe(3);

    const egressIssues = result.issues.filter((i) => i.file === "src/file_egress.py" && i.rule === "machine/egress");
    expect(egressIssues.length).toBe(5);
  });

  it("enforces Python alias resolution, Match/TryStar egress leaks, comments, disable governance, print, timers, SQL, secret env defaults, and test hygiene", async () => {
    const longFnBody = Array.from({ length: 252 }, (_, idx) => `    x_${idx} = ${idx}`).join("\n");
    const dir = makeProject("vs-lint-py-parity-", {
      "src/myapp/__init__.py": "",
      "src/myapp/svc.py": [
        '# spec/app.md, "Story: Run"',
        "import asyncio as aio",
        "import logging as lg",
        "import os as _os",
        "from os import getenv as ge",
        "import pickle as pk",
        "import subprocess as sp",
        "import time as t",
        "from typing import cast as c",
        "import yaml as ym",
        "from emulators import fake_srv",
        "",
        "# stray prose comment",
        "# DEPRECATED helper",
        "# noqa",
        "# type: ignore",
        "# pyright: ignore[reportPrivateUsage] -- forbidden",
        "# noqa: E402",
        "x = 1  # noqa: E402 -- valid reason",
        "",
        "def bad_fn(tok: SecretToken, cur, items=[]):",
        "    sp.getoutput('whoami')",
        "    c(SecretToken, tok)",
        "    pk.Unpickler(None)",
        "    ym.unsafe_load('a: 1')",
        "    compile('1+1', '<str>', 'eval')",
        "    print('debug')",
        "    t.sleep(1)",
        "    aio.sleep(2)",
        "    aio.sleep(0)",
        "    aio.sleep(0.0)",
        "    _ = _os.environ.get('API_SECRET', 'hardcoded')",
        "    _ = ge('DB_PASSWORD') or 'fallback'",
        "    cur.execute(f'SELECT * FROM users WHERE id = {tok}')",
        "    lg.info(tok)",
        "    assert tok is not None",
        "    raise NotImplementedError('stub')",
        "",
        "def too_long():",
        longFnBody,
        "    return 0",
      ].join("\n"),
      "src/myapp/api_egress.py": [
        "LEAKED = None",
        "def bad_egress(self, tok, cache, kind):",
        "    global LEAKED",
        "    raw = declassify_to_api(tok)",
        "    match kind:",
        "        case 'attr':",
        "            self.saved = raw",
        "        case 'dict':",
        "            cache['k'] = raw",
        "        case 'global':",
        "            LEAKED = raw",
        "    yield raw",
      ].join("\n"),
      "tests/test_hygiene.py": [
        "import pytest",
        "from unittest.mock import patch",
        "",
        "@pytest.mark.skip(reason='later')",
        "def test_skipped(mocker):",
        "    pytest.skip('nope')",
        "",
        "def test_monkey(monkeypatch):",
        "    monkeypatch.setattr('myapp.svc.bad_fn', lambda: None)",
        "    # vibestack-allow: python/no-mock -- cannot bypass own-module patch",
        "    patch('myapp.svc.bad_fn')",
      ].join("\n"),
    });

    const result = await lintPolyglotOwner(dir, "python");
    expect(result.ok).toBe(false);
    const rules = (file: string, rule: string) => result.issues.filter((i) => i.file === file && i.rule === rule);

    expect(rules("src/myapp/svc.py", "python/comments").length).toBe(1);
    expect(rules("src/myapp/svc.py", "python/disable-directives").length).toBe(4);
    expect(rules("src/myapp/svc.py", "python/no-print").length).toBe(1);
    expect(rules("src/myapp/svc.py", "python/no-timers").length).toBe(2);
    expect(rules("src/myapp/svc.py", "python/no-secret-env-default").length).toBe(2);
    expect(rules("src/myapp/svc.py", "python/no-sql-injection").length).toBe(1);
    expect(rules("src/myapp/svc.py", "machine/casts").length).toBe(1);
    expect(rules("src/myapp/svc.py", "machine/egress").length).toBeGreaterThanOrEqual(2);
    expect(rules("src/myapp/svc.py", "python/safety").length).toBeGreaterThanOrEqual(9);

    expect(rules("src/myapp/api_egress.py", "machine/egress").length).toBe(4);
    expect(rules("tests/test_hygiene.py", "python/test-hygiene").length).toBeGreaterThanOrEqual(4);
    expect(rules("tests/test_hygiene.py", "python/no-mock").some((i) => i.message.includes("project-owned"))).toBe(true);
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

  it("checks Rust src/lib/*, *_gen machine/own, comments, #[expect], Cargo [lints], SQL, secrets, timers, max-lines, test hygiene, and Solana rules", async () => {
    const longRustBody = Array.from({ length: 252 }, (_, idx) => `    let v_${idx} = ${idx};`).join("\n");
    const dir = makeProject("vs-lint-rs-parity-", {
      "Cargo.toml": [
        "[package]",
        'name = "demo-app"',
        'version = "0.1.0"',
        "[lints.rust]",
        'unsafe_code = "allow"',
        "[lints.clippy]",
        'unwrap_used = "allow"',
      ].join("\n"),
      "gen/Cargo.toml": '[package]\nname = "demo-gen"\nversion = "0.1.0"\n',
      "src/lib.rs": [
        "#![forbid(unsafe_code)]",
        "pub mod lib;",
      ].join("\n"),
      "src/lib/helper.rs": [
        '// spec/app.md, "Story: Help"',
        "/// Valid doc comment.",
        "use other_owner_gen::orders_machine::Machine;",
        "use demo_gen::counter_machine;",
        "// stray narrative comment",
        "// LEGACY implementation",
        "#[expect(clippy::unwrap_used)]",
        "#[allow(warnings)]",
        "pub fn bad_helper(id: u64) {",
        '    let _sec = std::env::var("API_SECRET").unwrap_or("hardcoded".into());',
        '    let _q = sqlx::query(&format!("SELECT * FROM t WHERE id = {}", id));',
        "    std::thread::sleep(std::time::Duration::from_secs(1));",
        "    tokio::time::sleep(std::time::Duration::from_millis(50));",
        "}",
        "pub fn too_long() {",
        longRustBody,
        "}",
      ].join("\n"),
      "src/net.egress.rs": [
        "use tracing::info;",
        "pub fn leak(tok: &SecretToken) -> Result<(), String> {",
        "    let raw = declassify_to_api(tok);",
        '    info!("{}", raw);',
        '    writeln!(buf, "{}", raw);',
        "    Err(raw.to_string())",
        "}",
      ].join("\n"),
      "tests/suite.rs": [
        "use mockall::automock;",
        "use insta::assert_snapshot;",
        "#[ignore]",
        "#[test]",
        "fn skipped_test() {",
        "    assert_snapshot!(1);",
        "}",
      ].join("\n"),
    });

    const rustRes = await lintPolyglotOwner(dir, "rust");
    expect(rustRes.ok).toBe(false);
    const by = (file: string, rule: string) => rustRes.issues.filter((i) => i.file === file && i.rule === rule);

    expect(by("Cargo.toml", "rust/unsafe").length).toBe(1);
    expect(by("Cargo.toml", "rust/hygiene").length).toBe(1);
    expect(by("src/lib/helper.rs", "machine/own").length).toBe(1);
    expect(by("src/lib/helper.rs", "rust/comments").length).toBe(1);
    expect(by("src/lib/helper.rs", "rust/hygiene").length).toBe(3);
    expect(by("src/lib/helper.rs", "rust/secrets").length).toBe(1);
    expect(by("src/lib/helper.rs", "rust/sql-injection").length).toBe(1);
    expect(by("src/lib/helper.rs", "rust/no-timers").length).toBe(2);
    expect(by("src/lib/helper.rs", "rust/max-lines").length).toBe(1);
    const egressMsgs = by("src/net.egress.rs", "machine/egress").map((i) => i.message);
    expect(egressMsgs.some((m) => m.includes("info!"))).toBe(true);
    expect(egressMsgs.some((m) => m.includes("writeln!"))).toBe(true);
    expect(egressMsgs.some((m) => m.includes("Err("))).toBe(true);
    expect(by("tests/suite.rs", "rust/test-hygiene").length).toBeGreaterThanOrEqual(4);

    const solDir = makeProject("vs-lint-solana-rules-", {
      "Cargo.toml": '[package]\nname = "vault"\nversion = "0.1.0"\n',
      "src/lib.rs": [
        "#![forbid(unsafe_code)]",
        "pub struct Accounts<'info> {",
        "    pub raw: AccountInfo<'info>,",
        "    /// CHECK: verified against PDA seed",
        "    pub ok_raw: UncheckedAccount<'info>,",
        "}",
        "pub fn math(a: u64, b: u64) -> u64 {",
        "    let x = a.wrapping_add(b);",
        "    // @audit intentional wrap",
        "    let y = x.wrapping_sub(1);",
        "    y",
        "}",
      ].join("\n"),
    });
    const solRes = await lintPolyglotOwner(solDir, "solana");
    expect(solRes.ok).toBe(false);
    expect(solRes.issues.filter((i) => i.rule === "solana/account-check").length).toBe(1);
    expect(solRes.issues.filter((i) => i.rule === "solana/unchecked-math").length).toBe(1);
  });

  it("expands globbed Cargo workspace members for lint-downgrade checks and own-crate resolution", async () => {
    const dir = makeProject("vs-lint-rs-glob-", {
      "Cargo.toml": [
        "[workspace]",
        'members = ["gen", "crates/*"]',
        'resolver = "2"',
      ].join("\n"),
      "gen/Cargo.toml": '[package]\nname = "demo-gen"\nversion = "0.1.0"\n',
      "gen/src/lib.rs": "pub mod counter_machine {}\n",
      "crates/worker/Cargo.toml": [
        "[package]",
        'name = "demo-worker"',
        'version = "0.1.0"',
        "[dependencies]",
        'aliased_gen = { path = "../../gen" }',
        "[lints.rust]",
        'unsafe_code = "warn"',
        "[lints.clippy]",
        'unwrap_used = { level = "warn", priority = 1 }',
      ].join("\n"),
      "crates/worker/src/lib.rs": [
        "#![forbid(unsafe_code)]",
        "use aliased_gen::counter_machine;",
        "use foreign_gen::orders_machine;",
      ].join("\n"),
    });

    const res = await lintPolyglotOwner(dir, "rust");
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.file === "crates/worker/Cargo.toml" && i.rule === "rust/unsafe")).toBe(true);
    expect(res.issues.some((i) => i.file === "crates/worker/Cargo.toml" && i.rule === "rust/hygiene")).toBe(true);
    const ownIssues = res.issues.filter((i) => i.file === "crates/worker/src/lib.rs" && i.rule === "machine/own");
    expect(ownIssues).toHaveLength(1);
    expect(ownIssues[0]!.message).toContain("foreign_gen");
  });

  it("threads opaque tables through buildReplaySteps via standIn for cross-target replay", async () => {
    const domain = {
      initial: { total: 0 },
      opaque: {
        fee: (_x: number): number => {
          throw new Error("opaque fee not bound");
        },
      },
      step(state: { total: number }, ev: { type: string; amount: number }) {
        return { total: state.total + ev.amount + domain.opaque.fee(ev.amount) };
      },
    };
    const model = {
      name: "pricer",
      opaques: [{ name: "fee", params: [{ name: "x", type: { kind: "int" } }], result: { kind: "int" } }],
      output: undefined,
    } as Parameters<typeof buildReplaySteps>[0];
    const tested = {
      spec: "pricer",
      source: "spec/pricer.md",
      sender: false,
      shape: {},
      transitions: ["charge"],
      events: [],
      journeys: [],
      traces: [[{ type: "charge", amount: 10 }]],
    } as unknown as Parameters<typeof buildReplaySteps>[1];
    const tableA = { fee: { rows: [[[10], 2]] as [unknown[], unknown][], otherwise: 1 } };
    const tableB = { fee: { rows: [[[10], 5]] as [unknown[], unknown][], otherwise: 0 } };

    const built = await buildReplaySteps(
      model,
      tested,
      () => Promise.resolve(domain),
      [
        { tables: tableA, events: [{ type: "charge", amount: 10 } as { type: string }] },
        { tables: tableB, events: [{ type: "charge", amount: 10 } as { type: string }] },
      ],
    );

    expect(built).toHaveLength(2);
    expect(built[0]![0]).toEqual({ state: { total: 0 }, tables: tableA });
    expect(built[0]![1]).toEqual({ event: { type: "charge", amount: 10 }, state: { total: 12 } });
    expect(built[1]![0]).toEqual({ state: { total: 0 }, tables: tableB });
    expect(built[1]![1]).toEqual({ event: { type: "charge", amount: 10 }, state: { total: 15 } });

    const bigPayload = [{
      tables: { fee: { rows: [[[10], 9_007_199_254_740_995n]] as [unknown[], unknown][], otherwise: 2n } },
      events: [{ type: "charge", amount: 10n, optional: undefined }],
    }];
    const encoded = encodeCachedValue(bigPayload);
    const fromJson = decodeCachedValue(JSON.parse(JSON.stringify(encoded))) as typeof bigPayload;
    const fromMem = decodeCachedValue(encoded) as typeof bigPayload;
    expect(fromJson).toEqual(fromMem);
    expect(fromJson[0]?.tables.fee?.rows[0]?.[1]).toBe(9_007_199_254_740_995n);
    expect(Object.hasOwn(fromMem[0]!.events[0]!, "optional")).toBe(false);
    const bigDomain = {
      initial: { total: 0n },
      opaque: { fee: (_x: number): bigint => 0n },
      step: (s: { total: bigint }, ev: { amount: bigint }) => ({ total: s.total + ev.amount + bigDomain.opaque.fee(Number(ev.amount)) }),
    };
    const bigSteps = await buildReplaySteps(model, tested, () => Promise.resolve(bigDomain), fromJson as Parameters<typeof buildReplaySteps>[3]);
    expect(bigSteps[0]?.[1]?.state).toEqual({ total: 9_007_199_254_741_005n });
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

  it("enforces Solidity assembly, unchecked, unchecked-call, disable governance, stray comments, script privkey, and lib/ exclusion", async () => {
    const dir = makeProject("vs-lint-sol-parity-", {
      "lib/forge-std/Test.sol": "// stray comment in dependency ignored\ncontract Test {}\n",
      "src/Vault.sol": [
        "// SPDX-License-Identifier: MIT",
        "pragma solidity ^0.8.28;",
        "contract Vault {",
        "    // stray narrative comment",
        "    // forge-lint: disable-next-line",
        "    // forge-lint: disable-next-line(tx-origin)",
        "    // slither-disable-next-line reentrancy-eth -- forbidden",
        "    // forge-lint: disable-next-line naming",
        "    // forge-lint: disable-next-line(unsafe-typecast)",
        "    // forge-lint: disable-next-line naming -- ABI spec match",
        "    function bad(address payable target) external {",
        "        assembly { mstore(0, 1) }",
        "        unchecked { uint256 x = 1 + 1; }",
        "        target.call{value: 1}(\"\");",
        "    }",
        "    function ok(address payable target) external {",
        "        // @audit safe bounded counter",
        "        unchecked { uint256 x = 1 + 1; }",
        "        (bool sent, ) = target.call{value: 1}(\"\");",
        "        require(sent);",
        "    }",
        "}",
      ].join("\n"),
      "script/Deploy.s.sol": [
        "// SPDX-License-Identifier: MIT",
        "pragma solidity ^0.8.28;",
        "contract Deploy {",
        "    uint256 privateKey = 0x1111111111111111111111111111111111111111111111111111111111111111;",
        "}",
      ].join("\n"),
      "test/Vault.t.sol": [
        "// SPDX-License-Identifier: MIT",
        '// spec/vault.md, "Story: Deposit"',
        "// DEPRECATED test helper",
        "contract VaultTest {}",
      ].join("\n"),
    });

    const res = await lintPolyglotOwner(dir, "solidity");
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.file.startsWith("lib/"))).toBe(false);
    expect(res.issues.filter((i) => i.rule === "solidity/comments").length).toBe(1);
    expect(res.issues.filter((i) => i.rule === "solidity/disable-directives").length).toBe(4);
    expect(res.issues.filter((i) => i.rule === "solidity/assembly").length).toBe(1);
    expect(res.issues.filter((i) => i.rule === "solidity/unchecked").length).toBe(1);
    expect(res.issues.filter((i) => i.rule === "solidity/unchecked-call").length).toBe(1);
    expect(res.issues.filter((i) => i.rule === "solidity/hardcoded-private-key").length).toBe(1);
    expect(res.issues.filter((i) => i.file === "test/Vault.t.sol" && i.rule === "solidity/hygiene").length).toBe(1);
  });
});

describe("lintPolyglotOwner (Swift & Kotlin policy linters)", () => {
  it("enforces Swift policy rules and passes compliant Swift code", async () => {
    const longSwiftBody = Array.from({ length: 252 }, (_, idx) => `    let v${idx} = ${idx}`).join("\n");
    const badDir = makeProject("vs-lint-swift-bad-", {
      "Sources/App.swift": [
        '// spec/app.md, "Story: Run"',
        "// stray comment",
        "// swiftlint:disable all -- forbidden",
        "// swiftlint:disable line_length",
        "func danger(token: SecretApiKey, opt: Int?) {",
        "    let _ = opt!",
        "    let _ = try! risky()",
        '    fatalError("boom")',
        "    let _ = unsafeBitCast(1, to: Int.self)",
        "    Thread.sleep(forTimeInterval: 1.0)",
        "    Task.sleep(nanoseconds: 100)",
        '    print("hi")',
        '    let _ = ProcessInfo.processInfo.environment["API_SECRET"] ?? "dev"',
        '    db.execute("SELECT * FROM t WHERE id = \\(opt)")',
        '    logger.info("tok=\\(token)")',
        "}",
        "func tooLong() {",
        longSwiftBody,
        "}",
      ].join("\n"),
      "Tests/AppTests.swift": [
        "func testSkip() throws {",
        '    throw XCTSkip("skip")',
        "}",
      ].join("\n"),
    });
    const badRes = await lintPolyglotOwner(badDir, "swift");
    expect(badRes.ok).toBe(false);
    for (const rule of [
      "swift/comments",
      "swift/disable-directives",
      "swift/force-unwrap",
      "swift/fatal",
      "swift/unsafe",
      "swift/no-timers",
      "swift/no-print",
      "swift/secrets",
      "swift/sql-injection",
      "swift/secret-log",
      "swift/max-lines",
      "swift/test-hygiene",
    ]) {
      expect(badRes.issues.some((i) => i.rule === rule), `missing ${rule}`).toBe(true);
    }

    const okDir = makeProject("vs-lint-swift-ok-", {
      "Sources/App.swift": [
        '// spec/app.md, "Story: Run"',
        "/// Clean Swift helper.",
        "// swiftlint:disable line_length -- wire protocol constant",
        "func ok(a: Int, b: Int) -> Int {",
        "    if a != b { return a + b }",
        "    return 0",
        "}",
      ].join("\n"),
    });
    const okRes = await lintPolyglotOwner(okDir, "swift");
    expect(okRes.ok, JSON.stringify(okRes.issues)).toBe(true);
  });

  it("enforces Kotlin policy rules and passes compliant Kotlin code", async () => {
    const longKtBody = Array.from({ length: 252 }, (_, idx) => `    val v${idx} = ${idx}`).join("\n");
    const badDir = makeProject("vs-lint-kt-bad-", {
      "src/main/kotlin/App.kt": [
        '// spec/app.md, "Story: Run"',
        "// stray comment",
        "// detekt:disable",
        '@Suppress("UNCHECKED_CAST")',
        '@Suppress("MagicNumber")',
        "fun danger(token: SecretApiKey, opt: Int?) {",
        "    val x = opt!!",
        '    TODO("later")',
        '    Runtime.getRuntime().exec("sh")',
        "    Thread.sleep(100)",
        "    delay(50)",
        '    println("hi")',
        '    val k = System.getenv("API_SECRET") ?: "dev"',
        '    db.rawQuery("SELECT * FROM users WHERE id = $x")',
        '    logger.info("tok=$token")',
        "}",
        "fun tooLong() {",
        longKtBody,
        "}",
      ].join("\n"),
      "src/test/kotlin/AppTest.kt": [
        "@Ignore",
        "fun testSkipped() {",
        "    val m = mockk<Any>()",
        "}",
      ].join("\n"),
    });
    const badRes = await lintPolyglotOwner(badDir, "kotlin");
    expect(badRes.ok).toBe(false);
    for (const rule of [
      "kotlin/comments",
      "kotlin/disable-directives",
      "kotlin/force-unwrap",
      "kotlin/fatal",
      "kotlin/unsafe",
      "kotlin/no-timers",
      "kotlin/no-print",
      "kotlin/secrets",
      "kotlin/sql-injection",
      "kotlin/secret-log",
      "kotlin/max-lines",
      "kotlin/test-hygiene",
    ]) {
      expect(badRes.issues.some((i) => i.rule === rule), `missing ${rule}`).toBe(true);
    }

    const okDir = makeProject("vs-lint-kt-ok-", {
      "src/main/kotlin/App.kt": [
        '// spec/app.md, "Story: Run"',
        "/** Clean Kotlin helper. */",
        '@Suppress("MagicNumber") // -- protocol header size',
        "suspend fun ok(a: Int, b: Int): Int {",
        "    delay(0)",
        "    return a + b",
        "}",
      ].join("\n"),
    });
    const okRes = await lintPolyglotOwner(okDir, "kotlin");
    expect(okRes.ok, JSON.stringify(okRes.issues)).toBe(true);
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
      "src/service.py": [
        '"""',
        "from gen.missing import step",
        '"""',
        "from gen.model_machine import AsyncMachine",
        "import gen.chat",
        "from gen import (",
        "    tokenizer as tok,",
        "    ledger_machine as account,",
        "    model_conformance,",
        ")",
        "import os, gen.sampling as sampler",
      ].join("\n"),
      "src/service_test.py": "import gen.only_in_test\n",
      "src/driver_service.py": "import gen.only_in_driver\n",
    });
    expect([...shelled(pyDir)].sort()).toEqual(["chat", "ledger", "model", "sampling", "tokenizer"]);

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
        `// ${fixtureCitation("spec/index.md", "Story: Add")}`,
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
      "src/service.py": "def count(): return 1\n",
      "tests/test_shared.py": [
        "from src.service import count",
        `# ${fixtureCitation("spec/index.md", "Story: PassCase")}`,
        "def test_pass_case():",
        "    assert count() == 1",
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

  it("blocks path traversal, expands '*' and segment globs, and honors globbed exclude in workspace discovery and Kani targeting", () => {
    const outer = makeProject("vs-ws-outer-", {
      "escaped/Cargo.toml": '[package]\nname = "escaped"\nversion = "0.1.0"\n[lints.rust]\nunsafe_code = "allow"\n',
      "escaped/src/lib.rs": "#[cfg(kani)]\nmod kani_proofs {}\n",
    });
    const ws = path.join(outer, "ws");
    for (const [rel, content] of Object.entries({
      "Cargo.toml": [
        "[workspace]",
        'members = ["*", "crates/app-*", "../*", "crates/../../escaped", "/tmp/evil"]',
        'exclude = ["crates/app-excluded-*", "skipped-*"]',
        'resolver = "2"',
      ].join("\n"),
      "gen/Cargo.toml": '[package]\nname = "ws_gen"\nversion = "0.1.0"\n',
      "gen/src/lib.rs": "#[cfg(kani)]\nmod kani_proofs {}\n",
      "top-crate/Cargo.toml": '[package]\nname = "top_crate"\nversion = "0.1.0"\n[lints.clippy]\nunwrap_used = "warn"\n',
      "top-crate/src/lib.rs": "pub fn ok() {}\n",
      "skipped-dir/Cargo.toml": '[package]\nname = "skipped_dir"\nversion = "0.1.0"\n[lints.rust]\nunsafe_code = "allow"\n',
      "skipped-dir/src/lib.rs": "#[cfg(kani)]\nmod kani_proofs {}\n",
      "crates/app-one/Cargo.toml": '[package]\nname = "app_one"\nversion = "0.1.0"\n',
      "crates/app-one/src/lib.rs": "#[cfg(kani)]\nmod kani_proofs {}\n",
      "crates/app-excluded-two/Cargo.toml": '[package]\nname = "app_excluded_two"\nversion = "0.1.0"\n[lints.rust]\nunsafe_code = "allow"\n',
      "crates/app-excluded-two/src/lib.rs": "#[cfg(kani)]\nmod kani_proofs {}\n",
    })) {
      const dest = path.join(ws, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content);
    }

    const discovered = discoverCargoWorkspaceMembers(ws);
    expect(discovered).toEqual(["crates/app-one", "top-crate"]);

    const memberDirs = parseWorkspaceMemberDirs(ws, path.join(ws, "Cargo.toml"));
    expect(memberDirs.map((d) => path.relative(ws, d).replaceAll("\\", "/"))).toEqual([
      "crates/app-one",
      "gen",
      "top-crate",
    ]);

    const lintIssues = auditCargoTomlLints(ws);
    expect(lintIssues.map((i) => i.file)).toEqual(["top-crate/Cargo.toml"]);

    const kaniTargets = resolveKaniTargetInvocations(ws);
    expect(kaniTargets).toEqual([
      { args: ["kani", "-p", "app_one"], label: "app_one" },
      { args: ["kani", "-p", "ws_gen"], label: "ws_gen" },
    ]);
  });
});
