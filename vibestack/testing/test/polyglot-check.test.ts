import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ownerConfigFor } from "../../config.ts";
import { readSpecs } from "../../parse.ts";
import { createTempTracker } from "../../targets/test/_helpers.ts";
import { checkPolyglotTestFiles, polyglotTestCitationLines, polyglotTestNames, rustInlineCitationLines } from "../check.ts";

const cite = (spec: string, heading: string): string => `${spec}, "${heading}"`;
const temps = createTempTracker();

function makeProject(files: Record<string, string>): string {
  const dir = temps.makeTempDir("vibestack-testing-polyglot-");
  for (const [rel, content] of Object.entries(files)) {
    const filePath = path.join(dir, rel);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
  }
  return dir;
}

function inspectProject(root: string) {
  const result = checkPolyglotTestFiles(root, "", readSpecs(root), ownerConfigFor(root, ""));
  return { ...result, details: result.problems.map((issue) => issue[3]).join("\n") };
}

afterEach(() => temps.cleanup());

const SPEC_INDEX = [
  "# Vaultbound",
  "",
  "## Story: Move player",
  "",
  "The player moves across the grid.",
].join("\n");

describe("checkPolyglotTestFiles on Cargo workspaces", () => {
  it("scans Cargo workspace member crates for citations, uncited tests, gen-only tests, and driver oracle isolation", () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({ defaults: { lang: "rust" } }),
      "Cargo.toml": '[workspace]\nmembers = ["gen", "crates/*"]\n',
      "spec/index.md": SPEC_INDEX,
      "gen/Cargo.toml": '[package]\nname = "demo_gen"\nversion = "0.1.0"\n',
      "crates/vaultbound/Cargo.toml": '[package]\nname = "vaultbound"\nversion = "0.1.0"\n',
      "crates/vaultbound/src/lib.rs": `// ${cite("spec/index.md", "Story: Nonexistent")}\npub fn move_player() {}\n`,
      "crates/vaultbound/src/bin/driver.rs": [
        "use demo_gen::game::step;",
        "fn main() { let _ = step; }",
      ].join("\n"),
      "crates/vaultbound/tests/uncited.rs": [
        "use vaultbound::move_player;",
        "#[test]",
        "fn test_without_citation() {",
        "    move_player();",
        "}",
      ].join("\n"),
      "crates/vaultbound/tests/gen_only.rs": [
        `// ${cite("spec/index.md", "Story: Move player")}`,
        "use demo_gen::game::Event;",
        "#[test]",
        "fn test_only_gen() {",
        "    let _ = std::any::type_name::<Event>();",
        "}",
      ].join("\n"),
    });

    const specs = readSpecs(root);
    const ownerCfg = ownerConfigFor(root, "");
    const result = checkPolyglotTestFiles(root, "", specs, ownerCfg);

    const summaries = result.problems.map((p) => p[2]);
    const details = result.problems.map((p) => p[3]).join("\n");

    expect(summaries.some((s) => s.includes("citations name no story or rule"))).toBe(true);
    expect(details).toContain("crates/vaultbound/src/lib.rs");

    expect(summaries.some((s) => s.includes("driver imports gen/ oracle logic directly"))).toBe(true);
    expect(details).toContain("crates/vaultbound/src/bin/driver.rs");

    expect(summaries.some((s) => s.includes("tests touch only generated code"))).toBe(true);
    expect(details).toContain("crates/vaultbound/tests/gen_only.rs");

    expect(summaries.some((s) => s.includes("tests cite no story or rule"))).toBe(true);
    expect(details).toContain("crates/vaultbound/tests/uncited.rs");
  });

  it("passes cleanly when Cargo workspace member tests cite stories, call the member crate, and drivers only import _conformance", () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({ defaults: { lang: "rust" } }),
      "Cargo.toml": '[workspace]\nmembers = ["gen", "crates/vaultbound"]\n',
      "spec/index.md": SPEC_INDEX,
      "gen/Cargo.toml": '[package]\nname = "demo_gen"\nversion = "0.1.0"\n',
      "crates/vaultbound/Cargo.toml": '[package]\nname = "vaultbound"\nversion = "0.1.0"\n',
      "crates/vaultbound/src/lib.rs": "pub fn move_player() {}\n",
      "crates/vaultbound/src/bin/driver.rs": [
        "use demo_gen::_conformance::StepResult;",
        "use demo_gen::game_conformance::*;",
        "fn main() { let _ = std::any::type_name::<StepResult>(); }",
      ].join("\n"),
      "crates/vaultbound/tests/gameplay.rs": [
        `// ${cite("spec/index.md", "Story: Move player")}`,
        "use demo_gen::game::Event;",
        "#[test]",
        "fn test_moves_via_crate() {",
        "    let _ = std::any::type_name::<Event>();",
        "    vaultbound::move_player();",
        "}",
      ].join("\n"),
    });

    const specs = readSpecs(root);
    const ownerCfg = ownerConfigFor(root, "");
    const result = checkPolyglotTestFiles(root, "", specs, ownerCfg);

    expect(result.problems).toEqual([]);
    expect(result.notes).toEqual([]);
    expect(result.citations.some((c) => c.at.startsWith("crates/vaultbound/tests/gameplay.rs:"))).toBe(true);
  });

  it("enforces inline #[cfg(test)] story citations, string-aware brace scanning, multiline driver oracle checks, and caches static analysis", () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({ defaults: { lang: "rust" } }),
      "Cargo.toml": '[workspace]\nmembers = ["gen", "crates/vaultbound"]\n',
      "spec/index.md": SPEC_INDEX,
      "gen/Cargo.toml": '[package]\nname = "demo_gen"\nversion = "0.1.0"\n',
      "crates/vaultbound/Cargo.toml": '[package]\nname = "vaultbound"\nversion = "0.1.0"\n',
      "crates/vaultbound/src/lib.rs": [
        "pub fn move_player() {}",
        "#[cfg(test)]",
        "mod tests {",
        "    #[test]",
        "    fn inline_uncited_with_braces() {",
        '        let s = "}";',
        '        let raw = r#"}"#;',
        "        // }",
        "        let _ = (s, raw);",
        "    }",
        "}",
      ].join("\n"),
      "crates/vaultbound/src/bin/driver.rs": [
        "use demo_gen::{",
        "    game::initial,",
        "    game::step,",
        "};",
        "fn main() { let _ = (initial, step); }",
      ].join("\n"),
      "crates/vaultbound/tests/braces.rs": [
        "use vaultbound::move_player;",
        "#[test]",
        "fn test_with_brace_in_string() {",
        '    let _ = "}";',
        `    // ${cite("spec/index.md", "Story: Move player")}`,
        "    move_player();",
        "}",
      ].join("\n"),
    });

    const specs = readSpecs(root);
    const ownerCfg = ownerConfigFor(root, "");
    const first = checkPolyglotTestFiles(root, "", specs, ownerCfg);
    const details = first.problems.map((p) => p[3]).join("\n");

    expect(details).toContain("crates/vaultbound/src/lib.rs:5");
    expect(details).toContain("crates/vaultbound/src/bin/driver.rs:1");
    expect(details).not.toContain("crates/vaultbound/tests/braces.rs");

    const cached = checkPolyglotTestFiles(root, "", specs, ownerCfg);
    expect(cached).toBe(first);
  });

  it("catches multiline Python driver oracle imports including `from gen import <mod>`", () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({ defaults: { lang: "python" } }),
      "pyproject.toml": '[project]\nname = "demo"\n',
      "spec/index.md": SPEC_INDEX,
      "src/app.py": "def run(): return True\n",
      "tests/drivers/index.py": [
        "from gen import (",
        "    index as oracle_mod,",
        ")",
        'NOTE = "# from gen.fake import step"',
        "def run_it(): return oracle_mod.initial()",
      ].join("\n"),
      "tests/test_app.py": [
        `# ${cite("spec/index.md", "Story: Move player")}`,
        "from app import run",
        "def test_ok(): assert run()",
      ].join("\n"),
    });

    const specs = readSpecs(root);
    const ownerCfg = ownerConfigFor(root, "");
    const result = checkPolyglotTestFiles(root, "", specs, ownerCfg);
    const details = result.problems.map((p) => p[3]).join("\n");
    expect(details).toContain("tests/drivers/index.py:1");
    expect(details).not.toContain("gen.fake");
  });
});

describe("Python static story evidence", () => {
  it("does not attribute disabled or shadowed Python tests to an active sibling", () => {
    const citation = `# ${cite("spec/index.md", "Story: Move player")}`;
    const root = makeProject({
      "tests/test_module.py": [citation, "import pytest", "pytestmark = pytest.mark.skip()", "def test_a(): assert run()"].join("\n"),
      "tests/test_method.py": [
        "import pytest",
        citation,
        "def test_a(): assert run()",
        citation,
        "def test_a(): assert 1 == 1",
        citation,
        "@pytest.mark.skipif(condition=True, reason='offline')",
        "def test_skipped(): assert run()",
        citation,
        "@pytest.mark.skipif(True and False, reason='active')",
        "def test_b(): assert run()",
      ].join("\n"),
    });
    expect(polyglotTestNames(path.join(root, "tests/test_module.py"), "spec").size).toBe(0);
    expect([...polyglotTestNames(path.join(root, "tests/test_method.py"), "spec")]).toEqual([[9, ["test_b"]]]);
  });

  it("distinguishes runnable methods from lookalikes and follows the application through helpers", () => {
    const story = cite("spec/index.md", "Story: Move player");
    const root = makeProject({
      "vibestack.json": JSON.stringify({ defaults: { lang: "python" } }),
      "spec/index.md": SPEC_INDEX,
      "src/app.py": "def run(): return True\n",
      "tests/drivers/script.py": [
        "import os, gen.game as alias",
        "import gen as model",
        "import os; from gen.game import advance as send",
        "from gen import _conformance",
        "from gen._conformance import Outcome",
        'unused = """',
        "from gen.fake import step",
        '"""',
      ].join("\n"),
      "src/test_moves.py": [
        "from __future__ import annotations",
        "import pytest",
        "from app import run",
        "from gen.game import initial as start",
        'text = """',
        "def test_fake():",
        `    # ${cite("spec/index.md", "False positive")}`,
        '"""',
        "def helper(): return run()",
        "class TestMoves:",
        "    @pytest.mark.parametrize(",
        '        "value", [1, 2],',
        "    )",
        "    async def test_active(",
        "        self, value,",
        "    ):",
        `        # ${story}`,
        "        assert helper() != start(value)",
        "    def test_oracle(self):",
        `        # ${story}`,
        "        assert start(1)",
        "    @pytest.mark.skip()",
        "    def test_disabled(self):",
        `        # ${story}`,
        "        assert run()",
        "    def test_empty(self): ...",
        "    def test_unrelated(self): assert helper()",
        "    def test_constant(self): assert True",
        "    def test_shadowed(self): assert run()",
        "    def test_shadowed(self): assert helper()",
      ].join("\n"),
    });
    const { details } = inspectProject(root);
    expect(details).not.toMatch(/gen\.fake|False positive|src\/test_moves\.py:1[1-8]\b/);
    for (const line of [1, 2, 3]) expect(details).toContain(`tests/drivers/script.py:${line}:`);
    expect(details).not.toMatch(/tests\/drivers\/script\.py:[45]:/);
    for (const line of [19, 22, 26, 27, 28, 29]) expect(details).toContain(`src/test_moves.py:${line}`);
  });
});

describe("Rust story evidence", () => {
  const citation = "// " + cite("spec/index.md", "Story: Move player");
  const base = {
    "vibestack.json": JSON.stringify({ defaults: { lang: "rust" } }),
    "spec/index.md": SPEC_INDEX,
    "Cargo.toml": '[package]\nname = "demo-app"\nversion = "0.1.0"\n',
    "gen/Cargo.toml": '[package]\nname = "demo-gen"\nversion = "0.1.0"\n',
  };

  it("keeps source and inactive inline references out of execution evidence", () => {
    const root = makeProject({
      ...base,
      "src/lib.rs": [
        citation,
        "pub fn run() -> bool { true }",
        'const EXAMPLE: &str = r###"',
        "#[test] fn fake() {}",
        citation,
        '"###;',
        "#[cfg(test)]",
        "mod tests {",
        "    use super::run;",
        "    " + citation,
        "    #[tokio::test(",
        '        flavor = "current_thread"',
        "    )]",
        "    async fn live() { assert!(run()); }",
        "    " + citation,
        "    #[ignore] #[test] fn ignored() { assert!(run()); }",
        "    " + citation,
        "    #[test] fn empty() { /* pretend */ }",
        "}",
        "#[test] fn uncited() { assert!(run()); }",
      ].join("\n"),
    });
    const file = path.join(root, "src/lib.rs");
    const { citations, details, notes } = inspectProject(root);
    expect(citations).toHaveLength(4);
    for (const line of [16, 18, 20]) expect(details).toContain("src/lib.rs:" + line);
    expect(details).not.toContain("src/lib.rs:14");
    expect([...rustInlineCitationLines(file, "src/lib.rs", "spec")]).toEqual([10, 15, 17]);
    expect([...polyglotTestCitationLines(file, "src/lib.rs", "spec")]).toEqual([10]);
    expect(polyglotTestNames(file, "spec").get(10)).toEqual(["tests::live"]);
    expect(notes).toEqual([]);
  });

  it("distinguishes local helper reachability from adjacent generated-only tests and orphan comments", () => {
    const root = makeProject({
      ...base,
      "src/lib.rs": "pub fn run() -> i32 { 1 }",
      "tests/test.rs": [
        "use demo_app::run as send;",
        "use demo_gen::{game::{initial as start}};",
        "fn helper() -> i32 { send() }",
        citation,
        "fn unrelated() {}",
        "#[test] fn uncited() { assert_eq!(helper(), 1); }",
        citation,
        "#[test] fn real() { assert_eq!(helper(), start()); }",
        citation,
        "#[test] fn generated() { assert_eq!(1, start()); }",
        citation,
        "#[test] fn empty() { assert!(true); }",
      ].join("\n"),
    });
    const { details } = inspectProject(root);
    for (const line of [6, 10, 12]) expect(details).toContain("tests/test.rs:" + line);
    expect(details).not.toContain("tests/test.rs:8");
    const file = path.join(root, "tests/test.rs");
    expect([...polyglotTestCitationLines(file, "tests/test.rs", "spec")]).toEqual([7]);
    expect(polyglotTestNames(file, "spec")).toEqual(new Map([[7, ["real"]]]));
  });

  it("does not credit disabled modules or mistake a generated symbol for an identically named app import", () => {
    const root = makeProject({
      ...base,
      "src/lib.rs": [
        "pub fn step() -> bool { true }",
        "#[cfg(test)]",
        "mod tests {",
        "    use super::*;",
        "    use super::step;",
        "    " + citation,
        "    #[test] fn real() { assert_eq!(step(), demo_gen::game::step()); }",
        "    " + citation,
        "    #[test] fn generated() { assert!(demo_gen::game::step()); }",
        "    " + citation,
        "    #[cfg_attr(test, ignore)]",
        "    #[test] fn ignored() { assert!(step()); }",
        "    #[cfg(any())]",
        "    mod disabled {",
        "        " + citation,
        "        #[test] fn never_runs() { assert!(super::step()); }",
        "    }",
        "    fn oracle() -> bool { demo_gen::game::step() }",
        "    " + citation,
        "    #[test] fn indirect() { assert!(oracle()); }",
        "    " + citation,
        "    #[test] fn compared() { assert_eq!(Game::run(), oracle()); }",
        "}",
        "struct Game;",
        "impl Game { fn run() -> bool { true } }",
      ].join("\n"),
    });
    const file = path.join(root, "src/lib.rs");
    const { details } = inspectProject(root);
    for (const line of [9, 12, 16, 20]) expect(details).toContain("src/lib.rs:" + line);
    expect(polyglotTestNames(file, "spec")).toEqual(new Map([[6, ["tests::real"]], [21, ["tests::compared"]]]));
    expect([...polyglotTestCitationLines(file, "src/lib.rs", "spec")]).toEqual([6, 21]);
  });

  it("checks configured Cargo and Python commands even outside conventional driver directories", () => {
    const root = makeProject({
      ...base,
      "vibestack.json": JSON.stringify({
        defaults: { lang: "rust" },
        drivers: {
          game: "cargo run --quiet -p demo-app --bin=bridge",
          data: { command: "uv run python adapter.py", cwd: "src" },
          auth: "python -m commands.auth",
        },
      }),
      "src/bin/bridge.rs": "use demo_gen::game::initial;",
      "src/bin/client.rs": "use demo_gen::game::initial;",
      "src/adapter.py": "from gen.game import initial",
      "src/commands/auth.py": "from gen.auth import initial",
    });
    const errors = inspectProject(root).problems;
    expect(errors).toHaveLength(1);
    for (const file of ["src/bin/bridge.rs", "src/adapter.py", "src/commands/auth.py"]) expect(errors[0]![3]).toContain(file);
    expect(errors[0]![3]).not.toContain("src/bin/client.rs");
  });

  it("tracks nested, renamed, direct and whole-module oracle access while preserving drivers using the generated protocol", () => {
    const root = makeProject({
      ...base,
      "src/bin/driver/main.rs": [
        "use demo_gen::game as alias;",
        "use demo_gen::{game::{self, can_move as check}, game_conformance::*};",
        "extern crate demo_gen as other;",
        "use demo_gen::game::Event;",
        'const EXAMPLE: &str = r#"use demo_gen::game::step;"#;',
        "/* outer /* nested */ use demo_gen::game::enabled; */",
        "fn main() { let _ = demo_gen :: game ::",
        "  move_player; }",
        "use r#gen::game::initial;",
        "use demo_gen::game_machine::{AsyncMachine as Engine, Machine};",
      ].join("\n"),
    });
    const { details } = inspectProject(root);
    for (const line of [1, 2, 3, 7, 9, 10]) expect(details).toContain("src/bin/driver/main.rs:" + line + ":");
    expect(details).toContain("::AsyncMachine");
    expect(details).toContain("::Machine");
    expect(details).toContain("::can_move");
    expect(details).not.toMatch(/::game_conformance|::Event|::step|::enabled/);
  });
});
