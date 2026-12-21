import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ResolvedOwnerConfig } from "../../config.ts";
import type { Model } from "../../gen.ts";
import { parseSpec, type Spec } from "../../parse.ts";
import { onPath } from "../../run.ts";
import type { Step } from "../../simulate.ts";
import { readSrc, type SrcFile } from "../../util.ts";
import { buildPythonEnv, pythonTarget, replayPythonBatch } from "../python.ts";
import { collectTargetFastStamps } from "../stamps.ts";
import type { EmitContext } from "../types.ts";
import {
  compileSpecsWithQuint,
  createTempTracker,
  makeTestMemory,
  makeTestOwnerConfig,
  writeEmittedFiles as writeFilesToGen,
} from "./_helpers.ts";

const STD_NUM_PATH = path.join(import.meta.dirname, "../../std/num.md");
const temps = createTempTracker();
const makeTempDir = temps.makeTempDir;

afterAll(() => temps.cleanup());

const makeMemory = makeTestMemory;

function defaultPythonOwner(dir = ""): ResolvedOwnerConfig {
  return makeTestOwnerConfig("python", "pyright", "pytest", {
    dir,
    faces: { effect: false, store: false, react: false, uniffi: false, hypothesis: true },
  });
}

async function compileSpecs(specs: Spec[]): Promise<Map<string, Model>> {
  return (await compileSpecsWithQuint(specs, makeTempDir("vs-py-qnt-"))).models;
}

function writeEmittedFiles(ownerDir: string, ctx: EmitContext): void {
  const res = pythonTarget.emitOwner(ctx);
  if (res instanceof Promise) throw new Error("expected synchronous emitOwner");
  writeFilesToGen(path.join(ownerDir, "gen"), res.files);
}

function runCommandAsync(
  cmd: string,
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<{ status: number; stdout: string; stderr: string; missing?: boolean }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { ...options, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
        const status = typeof err.code === "number" ? err.code : 1;
        resolve({ status, stdout: stdout ?? "", stderr: stderr ?? err.message, missing });
        return;
      }
      resolve({ status: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}

async function runPython(cwd: string, script: string): Promise<string> {
  const r = await runCommandAsync("python3", ["-c", script], {
    cwd,
    env: { ...process.env, PYTHONPATH: cwd, PYTHONDONTWRITEBYTECODE: "1" },
  });
  if (r.status !== 0) {
    throw new Error(`python3 failed (exit ${r.status}):\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
  }
  return r.stdout;
}

async function runRuff(cwd: string, target = "gen"): Promise<void> {
  const r = await runCommandAsync("ruff", ["check", "--select", "E4,E7,E9,F", target], { cwd });
  if (r.status !== 0) {
    throw new Error(`ruff check failed (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
  }
}

async function runStrictPyrightOnGen(cwd: string): Promise<void> {
  const ver = await runCommandAsync("pyright", ["--version"], { cwd });
  if (ver.missing) return;
  expect(ver.status, ver.stderr).toBe(0);
  const cfgPath = path.join(cwd, ".pyright-gen-check.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ include: ["gen"], typeCheckingMode: "strict", extraPaths: ["."], reportMissingTypeStubs: "none" }),
    "utf8",
  );
  try {
    const pr = await runCommandAsync("pyright", ["-p", cfgPath], { cwd });
    expect(pr.status, `${pr.stdout}\n${pr.stderr}`).toBe(0);
  } finally {
    fs.rmSync(cfgPath, { force: true });
  }
}

describe("Mode-1 Python native emitter and TargetBackend", () => {
  it.concurrent("emits rich spec with numerics, maps, sets, lists, tagged sums, sender, output and passes ruff + replay + wire checks", async () => {
    const numSpec = parseSpec("", "spec/num.md", fs.readFileSync(STD_NUM_PATH, "utf8"));
    const ledgerMd = [
      "# Ledger",
      "",
      "## Rules",
      "",
      "### Types and state",
      "",
      "```quint",
      'import num.* from "./num"',
      "",
      "type Role = Customer | Admin",
      "type Action = Deposit({ note: str }) | Reset",
      "type Effect = Notify({ target: str }) | Audit",
      "type Ledger = {",
      "  balance: int,",
      "  wei: U256,",
      "  tags: Set[str],",
      "  history: List[int],",
      "  meta: str -> str,",
      "  last: Action,",
      "}",
      "type StepOut = { state: Ledger, out: List[Effect] }",
      "",
      'pure val initial: Ledger = { balance: 0, wei: 0, tags: Set("init"), history: List(0), meta: Map(), last: Reset }',
      "pure val MAX_U256_COPY: U256 = MAX_U256",
      "",
      "pure def divTrunc(a: int, b: int): int = a / b",
      "pure def modTrunc(a: int, b: int): int = a % b",
      "pure def validPositive(n: int): bool = n > 0",
      "pure def alwaysNonNeg(s: Ledger): bool = s.balance >= 0",
      "pure def canCredit(s: Ledger, amount: int, by: Role): bool = amount > 0 and by == Admin",
      "pure def credit(s: Ledger, amount: int, weiDelta: U256, tag: str, key: str, value: str, by: Role): StepOut = {",
      "  val nextBal = s.balance + amount",
      "  {",
      "    state: {",
      "      ...s,",
      "      balance: nextBal,",
      "      wei: s.wei + weiDelta,",
      "      tags: s.tags.union(Set(tag)),",
      "      history: s.history.append(nextBal),",
      "      meta: s.meta.put(key, value),",
      "      last: Deposit({ note: tag }),",
      "    },",
      "    out: List(Notify({ target: key })),",
      "  }",
      "}",
      "pure def describeAction(a: Action): str = match a {",
      '  | Deposit(d) => d.note',
      '  | Reset => "reset"',
      "}",
      "```",
      "",
    ].join("\n");
    const ledgerSpec = parseSpec("", "spec/ledger.md", ledgerMd);
    const specs = [numSpec, ledgerSpec];
    const models = await compileSpecs(specs);
    const ownerDir = makeTempDir("vs-py-ledger-");
    const owner = defaultPythonOwner();
    const ctx: EmitContext = {
      root: ownerDir,
      ownerDir,
      namespace: "ledger-py",
      owner,
      specs,
      models,
      needed: ["num", "ledger"],
    };
    writeEmittedFiles(ownerDir, ctx);

    expect(fs.existsSync(path.join(ownerDir, "gen", "__init__.py"))).toBe(true);
    expect(fs.existsSync(path.join(ownerDir, "gen", "_machine.py"))).toBe(true);
    expect(fs.existsSync(path.join(ownerDir, "gen", "num.py"))).toBe(true);
    expect(fs.existsSync(path.join(ownerDir, "gen", "ledger.py"))).toBe(true);
    expect(fs.existsSync(path.join(ownerDir, "gen", "ledger_strategies.py"))).toBe(true);
    expect(fs.existsSync(path.join(ownerDir, "gen", "_vibestack.semgrep.yml"))).toBe(true);
    expect(fs.existsSync(path.join(ownerDir, "gen", "test_replay.py"))).toBe(true);

    await runRuff(ownerDir, "gen");
    await runStrictPyrightOnGen(ownerDir);

    const script = [
      "import json",
      "import pytest",
      "from gen import _machine, ledger",
      "",
      "# Exact truncating division & modulo across all sign quadrants",
      "assert _machine._qdiv(-7, 2) == -3",
      "assert _machine._qmod(-7, 2) == -1",
      "assert _machine._qdiv(7, -2) == -3",
      "assert _machine._qmod(7, -2) == 1",
      "assert _machine._qdiv(-7, -2) == 3",
      "assert _machine._qmod(-7, -2) == -1",
      "assert _machine._qdiv(0, -1) == 0",
      "assert _machine._qmod(0, -1) == 0",
      "assert ledger.divTrunc(-7, 2) == -3",
      "assert ledger.modTrunc(-7, 2) == -1",
      "with pytest.raises(ZeroDivisionError):",
      "    _machine._qdiv(1, 0)",
      "with pytest.raises(ZeroDivisionError):",
      "    _machine._qmod(1, 0)",
      "",
      "# Reject bool for int (type(True) is int is False!)",
      "with pytest.raises(ValueError):",
      "    _machine._check_safe_int(True)",
      "with pytest.raises(ValueError):",
      "    _machine._check_safe_int(False)",
      "assert ledger.parse_event({'type': 'credit', 'amount': True, 'weiDelta': '1', 'tag': 'a', 'key': 'k', 'value': 'v'}) is None",
      "",
      "# SafeInt > 2^53 - 1 rejected",
      "assert ledger.parse_event({'type': 'credit', 'amount': 9007199254740992, 'weiDelta': '1', 'tag': 'a', 'key': 'k', 'value': 'v'}) is None",
      "assert ledger.parse_event({'type': 'credit', 'amount': -9007199254740992, 'weiDelta': '1', 'tag': 'a', 'key': 'k', 'value': 'v'}) is None",
      "",
      "# U256 decimal-string wire validation",
      "max_u256 = str((1 << 256) - 1)",
      "ev_ok = ledger.parse_event({'type': 'credit', 'amount': 5, 'weiDelta': max_u256, 'tag': 't', 'key': '__proto__', 'value': 'safe', 'extraIgnored': 999})",
      "assert ev_ok is not None",
      "assert ev_ok.weiDelta == (1 << 256) - 1",
      "assert 'extraIgnored' not in ledger.encode_event(ev_ok)",
      "# Reject non-string U256, leading zero, negative, overflow",
      "assert ledger.parse_event({'type': 'credit', 'amount': 5, 'weiDelta': 123, 'tag': 't', 'key': 'k', 'value': 'v'}) is None",
      "assert ledger.parse_event({'type': 'credit', 'amount': 5, 'weiDelta': '01', 'tag': 't', 'key': 'k', 'value': 'v'}) is None",
      "assert ledger.parse_event({'type': 'credit', 'amount': 5, 'weiDelta': '1\\n', 'tag': 't', 'key': 'k', 'value': 'v'}) is None",
      "assert ledger.parse_event({'type': 'credit', 'amount': 5, 'weiDelta': '-1', 'tag': 't', 'key': 'k', 'value': 'v'}) is None",
      "assert ledger.parse_event({'type': 'credit', 'amount': 5, 'weiDelta': str(1 << 256), 'tag': 't', 'key': 'k', 'value': 'v'}) is None",
      "",
      "# Execute transition & verify $-free FrozenMap keys (__proto__, constructor)",
      "assert ledger.enabled(ledger.initial, ev_ok, 'Admin') is True",
      "assert ledger.enabled(ledger.initial, ev_ok, 'Customer') is False",
      "stepped = ledger.step(ledger.initial, ev_ok, 'Admin')",
      "ev2 = ledger.parse_event({'type': 'credit', 'amount': 2, 'weiDelta': '0', 'tag': 't2', 'key': 'constructor', 'value': 'ok'})",
      "assert ev2 is not None",
      "stepped2 = ledger.step(stepped.state, ev2, 'Admin')",
      "assert stepped2.state.meta['__proto__'] == 'safe'",
      "assert stepped2.state.meta['constructor'] == 'ok'",
      "wire = ledger.encode_state(stepped2.state)",
      "assert wire['meta'] == {'__proto__': 'safe', 'constructor': 'ok'}",
      "assert not any(k.startswith('$') for k in wire['meta'])",
      "assert wire['wei'] == max_u256",
      "rt = ledger.parse_state(json.loads(json.dumps(wire)))",
      "assert rt == stepped2.state",
      "",
      "# parse_state forbids unknown fields and duplicate set elements",
      "bad_extra = dict(wire, rogue=1)",
      "assert ledger.parse_state(bad_extra) is None",
      "bad_dup = dict(wire, tags=['init', 'init'])",
      "assert ledger.parse_state(bad_dup) is None",
      "bad_bool_bal = dict(wire, balance=True)",
      "assert ledger.parse_state(bad_bool_bal) is None",
      "",
      "# Checked value and matchVariant",
      "assert ledger.try_valid_ValidPositive(5) is not None",
      "assert ledger.try_valid_ValidPositive(0) is None",
      "assert ledger.describeAction(ledger.Action_Deposit(note='hi')) == 'hi'",
      "assert ledger.describeAction(ledger.Action_Reset()) == 'reset'",
      "",
      "# FrozenMap immutability & hashability",
      "assert hash(stepped2.state.meta) == hash(rt.meta)",
      "with pytest.raises(AttributeError):",
      "    stepped2.state.meta.foo = 1  # type: ignore[attr-defined]",
      "print('ALL_OK')",
    ].join("\n");
    expect((await runPython(ownerDir, script)).trim()).toBe("ALL_OK");

    const traces: Step[][] = [[
      {
        state: {
          balance: 0,
          wei: "0",
          tags: ["init"],
          history: [0],
          meta: {},
          last: { tag: "Reset" },
        },
      },
      {
        event: {
          type: "credit",
          amount: 10,
          weiDelta: "1000000000000000000",
          tag: "paid",
          key: "__proto__",
          value: "v1",
          by: "Admin",
        } as Step["event"],
        state: {
          balance: 10,
          wei: "1000000000000000000",
          tags: ["init", "paid"],
          history: [0, 10],
          meta: { ["__proto__"]: "v1" },
          last: { tag: "Deposit", note: "paid" },
        },
        out: [{ tag: "Notify", target: "__proto__" }],
      },
    ]];

    const memory = makeMemory(ownerDir);
    const replayOutcome = await pythonTarget.replay!({
      root: ownerDir,
      ownerDir,
      owner,
      spec: ledgerSpec,
      model: models.get("ledger")!,
      traces,
      wireRoundtrip: true,
      memory,
    });
    expect(replayOutcome.ok, replayOutcome.detail).toBe(true);
    expect(replayOutcome.summary).toContain("1 traces");
  });

  it.concurrent("enforces Secret confidentiality (TypeError on str/format/JSON, redacted repr) and valid Semgrep rules", async () => {
    const secretMd = [
      "# Vault",
      "",
      "## Rules",
      "",
      "### Secret handling",
      "",
      "```quint",
      "type SecretCard = str",
      "type Vault = { card: SecretCard, count: int }",
      'pure val initial: Vault = { card: "", count: 0 }',
      "pure def alwaysNonNeg(v: Vault): bool = v.count >= 0",
      "pure def store(v: Vault, card: SecretCard): Vault = { card: card, count: v.count + 1 }",
      "pure def declassifyToGateway(c: SecretCard): str = c",
      "```",
      "",
    ].join("\n");
    const vaultSpec = parseSpec("", "spec/vault.md", secretMd);
    const models = await compileSpecs([vaultSpec]);
    const ownerDir = makeTempDir("vs-py-vault-");
    const owner = defaultPythonOwner();
    writeEmittedFiles(ownerDir, {
      root: ownerDir,
      ownerDir,
      namespace: "vault-py",
      owner,
      specs: [vaultSpec],
      models,
      needed: ["vault"],
    });

    await runRuff(ownerDir, "gen");

    const script = [
      "import json",
      "import pytest",
      "import yaml",
      "from pathlib import Path",
      "from gen import _machine, vault, test_replay",
      "",
      "ev = vault.parse_event({'type': 'store', 'card': '4111-1111'})",
      "assert ev is not None",
      "nxt = vault.step(vault.initial, ev)",
      "card = nxt.card",
      "assert repr(card) == '<Secret:SecretCard>'",
      "assert '4111-1111' not in repr(card)",
      "with pytest.raises(TypeError):",
      "    str(card)",
      "with pytest.raises(TypeError):",
      "    f'{card}'",
      "with pytest.raises(TypeError):",
      "    json.dumps(card)",
      "with pytest.raises(TypeError):",
      "    _machine.to_wire(card)",
      "with pytest.raises(TypeError):",
      "    vault.encode_state(nxt)",
      "assert vault.declassifyToGateway(card) == '4111-1111'",
      "first = {'state': {'card': '', 'count': 0}}",
      "probe = {'name': 'store', 'picks': {'card': 'private'}, 'result': {'card': 'private', 'count': 1}}",
      "test_replay._replay_trace('vault', [first, {'evaluated': probe}], True)",
      "probe['result']['card'] = 'different'",
      "with pytest.raises(AssertionError, match='store result mismatch') as failure:",
      "    test_replay._replay_trace('vault', [first, {'evaluated': probe}], True)",
      "assert 'private' not in str(failure.value) and 'different' not in str(failure.value)",
      "probe['picks']['card'] = ['private']",
      "with pytest.raises(ValueError, match='invalid Secret') as malformed:",
      "    test_replay._replay_trace('vault', [first, {'evaluated': probe}], True)",
      "assert 'private' not in str(malformed.value) and malformed.value.__suppress_context__",
      "",
      "# Validate Semgrep YAML structure and all 5 required rules",
      "rules_doc = yaml.safe_load(Path('gen/_vibestack.semgrep.yml').read_text(encoding='utf-8'))",
      "rule_ids = [r['id'] for r in rules_doc['rules']]",
      "assert rule_ids == [",
      "    'vibestack-no-capability-forgery',",
      "    'vibestack-sender-auth-only',",
      "    'vibestack-no-capability-cast',",
      "    'vibestack-no-setattr-bypass',",
      "    'vibestack-egress-sink-only',",
      "]",
      "for r in rules_doc['rules']:",
      "    assert r['languages'] == ['python']",
      "    assert r['severity'] == 'ERROR'",
      "    assert 'gen/**' in r['paths']['exclude']",
      "    assert 'pattern' in r or 'pattern-either' in r",
      "print('SECRET_OK')",
    ].join("\n");
    expect((await runPython(ownerDir, script)).trim()).toBe("SECRET_OK");

    const semgrepVer = await runCommandAsync("semgrep", ["--version"], { cwd: ownerDir });
    if (!semgrepVer.missing && semgrepVer.status === 0) {
      const semgrepCheck = await runCommandAsync("semgrep", ["--validate", "--config", "gen/_vibestack.semgrep.yml"], {
        cwd: ownerDir,
      });
      expect(semgrepCheck.status, `${semgrepCheck.stdout}\n${semgrepCheck.stderr}`).toBe(0);
    }

    const traces: Step[][] = [[
      { state: { card: "", count: 0 } },
      { event: { type: "store", card: "4111-1111" } as Step["event"], state: { card: "4111-1111", count: 1 } },
    ]];
    const memory = makeMemory(ownerDir);
    const replayRes = await pythonTarget.replay!({
      root: ownerDir,
      ownerDir,
      owner,
      spec: vaultSpec,
      model: models.get("vault")!,
      traces,
      wireRoundtrip: true,
      memory,
    });
    expect(replayRes.ok, replayRes.detail).toBe(true);
  });

  it.concurrent("replays stateless Quint probes with typed opaque arguments and rejects incomplete or incorrect batches", async () => {
    const num = parseSpec("", "spec/num.md", fs.readFileSync(STD_NUM_PATH, "utf8"));
    const spec = parseSpec("", "spec/rates.md", [
      "# Rates",
      "",
      "## Rules",
      "",
      "### A quote returns an exact amount",
      "",
      "```quint",
      'import num.* from "./num"',
      "const quote: (U256) => U256",
      "pure def amount(n: U256): U256 = quote(n)",
      "```",
      "",
      "### Amounts are nonnegative",
      "",
      "```quint",
      "pure def lawPositive(n: U256): bool = n >= 0",
      "pure def lawTooSmall(n: U256): bool = n < 2",
      "```",
      "",
    ].join("\n"));
    const specs = [num, spec];
    const models = await compileSpecs(specs);
    const ownerDir = makeTempDir("vs-py-stateless-");
    const owner = defaultPythonOwner();
    writeEmittedFiles(ownerDir, { root: ownerDir, ownerDir, namespace: "rates", owner, specs, models, needed: ["num", "rates"] });
    const req = { root: ownerDir, ownerDir, owner, spec, model: models.get("rates")!, wireRoundtrip: true, memory: makeMemory(ownerDir) };
    const first: Step = { tables: { quote: { rows: [[[3n], 7n]], otherwise: 11n } } };
    const amount: Step = { evaluated: { name: "amount", picks: { n: 3n }, result: 7n } };
    const law: Step = { law: { name: "lawPositive", args: { n: 5n } }, lawsHold: true };
    const [valid, mismatch, unknownEval, unknownLaw, wrongLaw, empty, tablesOnly, duplicate] = await replayPythonBatch([
      { ...req, traces: [[first, amount, law, { evaluated: { name: "amount", picks: { n: 8n }, result: 11n } }]] },
      { ...req, traces: [[first, { evaluated: { name: "amount", picks: { n: 3n }, result: 11n } }]] },
      { ...req, traces: [[first, { evaluated: { name: "unknownEval", picks: {}, result: 1 } }]] },
      { ...req, traces: [[first, { law: { name: "unknownLaw", args: {} }, lawsHold: true }]] },
      { ...req, traces: [[first, { ...law, lawsHold: false }]] },
      { ...req, traces: [] },
      { ...req, traces: [[first]] },
      { ...req, traces: [[{ tables: { quote: { rows: [[[3n], 9n], [[3n], 7n]], otherwise: 11n } } }, amount]] },
    ]);
    expect(valid?.ok, valid?.detail).toBe(true);
    for (const result of [mismatch, unknownEval, unknownLaw, wrongLaw, empty]) expect(result?.ok).toBe(false);
    expect(mismatch?.detail).toContain("amount result mismatch");
    expect(unknownEval?.detail).toContain("unknownEval");
    expect(unknownLaw?.detail).toContain("unknownLaw");
    expect(wrongLaw?.detail).toContain("lawPositive result mismatch");
    expect(tablesOnly).toMatchObject({ ok: false, cacheable: false, detail: expect.stringContaining("sampling sets") });
    expect(duplicate).toMatchObject({ ok: false, detail: expect.stringContaining("duplicate argument in opaque table quote") });
    const optimized = await runCommandAsync("python3", ["-O", "-c", "from gen.test_replay import _replay_trace; _replay_trace('rates', [{}], True)"], { cwd: ownerDir });
    expect(optimized.status).not.toBe(0);
    expect(optimized.stderr).toContain("requires enabled assertions");
    expect(fs.readdirSync(path.join(ownerDir, ".spec-cache")).filter((f) => f.endsWith(".jsonl"))).toEqual([]);
    const properties = await pythonTarget.runTests!({
      root: ownerDir, ownerDir, dirPrefix: "", owner, specs, mode: "normal", fresh: true, memory: req.memory,
    });
    expect(properties?.ok).toBe(false);
    expect(properties?.detail).toContain("test_rates_lawTooSmall");
    expect(properties?.detail).toContain("1 failed, 4 passed");
  });

  it.concurrent("supports opaque functions via Protocol, typecheck/tests/fingerprint/stamps, and isTestFile", async () => {
    const opaqueMd = [
      "# Pricer",
      "",
      "## Rules",
      "",
      "### Pricing",
      "",
      "```quint",
      "const quote: (int) => int",
      "type Pricer = { last: int }",
      "pure val initial: Pricer = { last: 0 }",
      "pure def alwaysNonNeg(p: Pricer): bool = p.last >= 0",
      "pure def price(p: Pricer, x: int): Pricer = { last: quote(x) }",
      "```",
      "",
    ].join("\n");
    const pricerSpec = parseSpec("", "spec/pricer.md", opaqueMd);
    const models = await compileSpecs([pricerSpec]);
    const ownerDir = makeTempDir("vs-py-pricer-");
    const owner = defaultPythonOwner();
    writeEmittedFiles(ownerDir, {
      root: ownerDir,
      ownerDir,
      namespace: "pricer-py",
      owner,
      specs: [pricerSpec],
      models,
      needed: ["pricer"],
    });

    fs.mkdirSync(path.join(ownerDir, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(ownerDir, "tests", "test_pricer.py"),
      [
        "from gen import pricer",
        "",
        "",
        "class StubOpaque:",
        "    def quote(self, p0: int) -> int:",
        "        return p0 * 10",
        "",
        "",
        "def test_price() -> None:",
        "    op = StubOpaque()",
        "    nxt = pricer.step(pricer.initial, pricer.Event_price(x=3), op)",
        "    assert nxt.last == 30",
        "",
      ].join("\n"),
      "utf8",
    );

    const memory = makeMemory(ownerDir);
    const traces: Step[][] = [[
      {
        state: { last: 0 },
        tables: { quote: { rows: [[[3], 30]], otherwise: 0 } },
      },
      {
        event: { type: "price", x: 3 } as Step["event"],
        state: { last: 30 },
      },
    ]];
    const replayRes = await pythonTarget.replay!({
      root: ownerDir,
      ownerDir,
      owner,
      spec: pricerSpec,
      model: models.get("pricer")!,
      traces,
      wireRoundtrip: true,
      memory,
    });
    expect(replayRes.ok, replayRes.detail).toBe(true);

    const realPyrightCheck = await runCommandAsync("pyright", ["--version"], { cwd: ownerDir });
    const tcInitial = await pythonTarget.typecheck({
      root: ownerDir,
      ownerDir,
      dirPrefix: "",
      owner,
      memory: makeMemory(ownerDir),
    });
    if (!realPyrightCheck.missing && realPyrightCheck.status === 0) {
      expect(tcInitial?.ok, tcInitial?.detail).toBe(true);
    } else {
      expect(tcInitial?.ok).toBe(false);
      expect(tcInitial?.detail).toContain("pyright");
    }

    const venvBin = path.join(ownerDir, ".venv", "bin");
    fs.mkdirSync(venvBin, { recursive: true });
    const fakePyright = path.join(venvBin, "pyright");
    fs.writeFileSync(fakePyright, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const tcRes = await pythonTarget.typecheck({
      root: ownerDir,
      ownerDir,
      dirPrefix: "",
      owner,
      memory,
    });
    expect(tcRes?.ok, tcRes?.detail).toBe(true);

    const testRes = await pythonTarget.runTests!({
      root: ownerDir,
      ownerDir,
      dirPrefix: "",
      owner,
      specs: [pricerSpec],
      mode: "normal",
      fresh: false,
      memory,
    });
    expect(testRes?.ok, testRes?.detail).toBe(true);
    const run = () => pythonTarget.runTests!({ root: ownerDir, ownerDir, dirPrefix: "", owner, specs: [pricerSpec], mode: "normal", fresh: false, memory });
    const pytestConfig = path.join(ownerDir, "pytest.ini");
    for (const [options, missing] of [["--collect-only", "tests"], ['-k "not test_properties"', "generated properties"], ["-k test_properties", "project tests"]]) {
      fs.writeFileSync(pytestConfig, `[pytest]\naddopts = ${options}\n`);
      const skipped = await run();
      expect(skipped?.ok, skipped?.detail).toBe(false);
      expect(skipped?.summary).toContain(`did not confirm passing ${missing}`);
      expect(skipped?.detail).toContain("PYTEST_ADDOPTS");
      expect(skipped?.cacheable).toBe(false);
    }
    fs.unlinkSync(pytestConfig);
    fs.writeFileSync(path.join(ownerDir, "test_external.py"), "def test_extra() -> None:\n    assert False, 'external test ran'\n");
    const failed = await run();
    expect(failed?.ok).toBe(false);
    expect(failed?.detail).toContain("external test ran");
    const helper = path.join(ownerDir, "expected.py");
    const timestamp = new Date("2026-01-01T00:00:00Z");
    fs.writeFileSync(helper, "value = 0\n");
    fs.utimesSync(helper, timestamp, timestamp);
    fs.writeFileSync(path.join(ownerDir, "test_external.py"), "from gen import pricer\nimport expected\n\ndef test_extra() -> None:\n    assert pricer.initial.last == expected.value\n");
    const restored = await run();
    expect(restored?.ok, restored?.detail).toBe(true);
    expect(restored?.detail).toContain("4 passed");
    fs.writeFileSync(helper, "value = 1\n");
    fs.utimesSync(helper, timestamp, timestamp);
    const sameTimestamp = await run();
    expect(sameTimestamp?.ok).toBe(false);
    expect(sameTimestamp?.detail).toContain("test_extra");

    const fp = await pythonTarget.fingerprint(ownerDir);
    expect(fp.id).toBe("python");
    expect(fp.version).toContain("Python");

    const clock = { maxCtimeMs: 0 };
    const stamps = pythonTarget.fastStamps!(ownerDir, ownerDir, clock);
    expect(stamps.length).toBeGreaterThan(0);
    expect(clock.maxCtimeMs).toBeGreaterThan(0);

    const inputHash = pythonTarget.inputFingerprint!(ownerDir, "tests", "normal");
    expect(typeof inputHash).toBe("string");
    expect(inputHash!.length).toBeGreaterThan(8);

    expect(pythonTarget.isTestFile!("tests/test_pricer.py")).toBe(true);
    expect(pythonTarget.isTestFile!("tests/unit/test_nested.py")).toBe(true);
    expect(pythonTarget.isTestFile!("test/pricer_test.py")).toBe(true);
    expect(pythonTarget.isTestFile!("src/pricer.py")).toBe(false);
    expect(pythonTarget.isTestFile!("tests/drivers/test_price.py")).toBe(false);
    fs.mkdirSync(path.join(ownerDir, "tests", "drivers"), { recursive: true });
    for (const file of ["tests/drivers/test_price.py", "tests/driver_price_test.py"]) {
      fs.writeFileSync(path.join(ownerDir, file), "def test_not_a_journey(): raise AssertionError()\n");
    }
    fs.mkdirSync(path.join(ownerDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(ownerDir, "src", "price_test.py"), "def test_price_colocated(): assert 1 == 2\n");
    const colocated = await pythonTarget.runTests!({
      root: ownerDir, ownerDir, dirPrefix: "", owner, specs: [pricerSpec], mode: "normal", fresh: false, memory,
    });
    expect(colocated?.ok).toBe(false);
    expect(colocated?.detail).toContain("test_price_colocated");
    expect(colocated?.detail).not.toContain("test_not_a_journey");
  });

  it.each(["driver", "pythonpath"])("rechecks a pytest suite that imports a %s helper outside ordinary test inputs", async (kind) => {
    const root = makeTempDir("vs-py-import-");
    const owner = defaultPythonOwner();
    const memory = makeMemory(root);
    const suite = path.join(root, "tests");
    fs.mkdirSync(path.join(suite, "drivers"), { recursive: true });
    fs.writeFileSync(path.join(suite, "__init__.py"), "");
    const module = kind === "driver" ? "tests.drivers.helpers" : "helpers";
    fs.writeFileSync(path.join(suite, "test_calc.py"), "from " + module + " import value\ndef test_value(): assert value == 1\n");
    const run = () => pythonTarget.runTests!({ root, ownerDir: root, dirPrefix: "", owner, specs: [], mode: "normal", fresh: false, memory });
    const dir = kind === "driver" ? path.join(suite, "drivers") : makeTempDir("vs-py-helpers-");
    if (kind === "pythonpath") fs.writeFileSync(path.join(root, "pytest.ini"), "[pytest]\npythonpath = " + JSON.stringify(dir) + "\n");
    const helper = path.join(dir, "helpers.py");
    fs.writeFileSync(helper, "value = 1\n");
    const first = await run();
    expect(first?.ok, first?.detail).toBe(true);
    expect(first?.cacheable).toBe(false);
    fs.writeFileSync(helper, "value = 2\n");
    const changed = await run();
    expect(changed?.ok, changed?.detail).toBe(false);
    expect(changed?.detail).toContain("assert 2 == 1");
  }, 60_000);

  it("executes a linked pytest file and refuses to reuse a result across changes to the linked source", async () => {
    const root = makeTempDir("vs-py-linked-");
    const owner = defaultPythonOwner();
    const memory = makeMemory(root);
    const linked = path.join(makeTempDir("vs-py-source-"), "test_calc.py");
    fs.writeFileSync(linked, "def test_linked(): assert 1\n");
    fs.mkdirSync(path.join(root, "tests"));
    fs.symlinkSync(linked, path.join(root, "tests", "test_calc.py"));
    for (const kind of ["types", "tests", "driver"] as const) {
      expect(pythonTarget.inputFingerprint!(root, kind, "normal")).toBeUndefined();
    }
    const run = () => pythonTarget.runTests!({ root, ownerDir: root, dirPrefix: "", owner, specs: [], mode: "normal", fresh: false, memory });
    expect(await run()).toMatchObject({ ok: true, cacheable: false, detail: expect.stringContaining("1 passed") });
    fs.writeFileSync(linked, "def test_linked(): assert 0\n");
    expect(await run()).toMatchObject({ ok: false, cacheable: false, detail: expect.stringContaining("test_linked") });
  }, 60_000);

  it("requires pytest to execute the suite despite selectors and rechecks supplied configuration paths", async () => {
    const root = makeTempDir("vs-py-selection-");
    const ownerDir = path.join(root, "apps", "api");
    const owner = defaultPythonOwner("apps/api");
    const memory = makeMemory(root);
    const suite = path.join(ownerDir, "tests");
    fs.mkdirSync(suite, { recursive: true });
    fs.writeFileSync(path.join(suite, "test_main.py"), "def test_main(): assert 1\n");
    const rejected = path.join(suite, "test_limits.py");
    fs.writeFileSync(rejected, "import pytest\n@pytest.mark.deferred\ndef test_omitted(): assert False\n");
    const config = path.join(ownerDir, "package profile.ini");
    const opts = process.env.PYTEST_ADDOPTS;
    const run = (options: string) => {
      process.env.PYTEST_ADDOPTS = options;
      return pythonTarget.runTests!({ root, ownerDir, dirPrefix: "apps/api/", owner, specs: [], mode: "normal", fresh: false, memory });
    };
    try {
      for (const selector of ['-k "not omitted"', '-m "not deferred"', "--deselect=tests/test_limits.py::test_omitted", "--ignore=tests/test_limits.py"]) {
        const partial = await run(selector);
        expect(partial?.ok, partial?.detail).toBe(false);
        expect(partial?.cacheable).toBe(false);
        expect(partial?.detail).toContain("tests/test_limits.py");
        expect(partial?.detail).toContain("PYTEST_ADDOPTS");
      }
      const setup = await run("--setup-only");
      expect(setup?.ok, setup?.detail).toBe(false);
      expect(setup?.detail).toContain("setup-only");
      fs.writeFileSync(rejected, "def test_omitted(): assert 1\n");
      const options = "--tb=short --disable-warnings -o log_cli=false";
      const ordinary = await run(options);
      expect(ordinary?.ok, ordinary?.detail).toBe(true);
      expect(ordinary?.cacheable).toBe(true);
      const inherited = path.join(root, "pytest.ini");
      fs.writeFileSync(inherited, "[pytest]\naddopts = -k main\n");
      fs.writeFileSync(path.join(root, "apps", "conftest.py"), "");
      const stamps = new Map(collectTargetFastStamps("python", ownerDir, root));
      expect(stamps.has("pytest.ini")).toBe(true);
      expect(stamps.has("apps/conftest.py")).toBe(true);
      expect(await run(options)).toMatchObject({ ok: false, cacheable: false, detail: expect.stringContaining("tests/test_limits.py") });
      fs.unlinkSync(inherited);
      fs.writeFileSync(path.join(ownerDir, "args.txt"), "-k\ntest\n");
      expect(await run("@args.txt")).toMatchObject({ ok: true, cacheable: false });
      fs.writeFileSync(config, "[pytest]\naddopts = -q\n");
      const supplied = '-c "package profile.ini"';
      const complete = await run(supplied);
      expect(complete?.ok, complete?.detail).toBe(true);
      expect(complete?.cacheable).toBe(false);
      fs.writeFileSync(config, "[pytest]\naddopts = -k main\n");
      expect(await run(supplied)).toMatchObject({ ok: false, cacheable: false, detail: expect.stringContaining("tests/test_limits.py") });
    } finally {
      if (opts === undefined) delete process.env.PYTEST_ADDOPTS;
      else process.env.PYTEST_ADDOPTS = opts;
    }
  }, 180_000);

  it.concurrent("fixes the 3 Python bugs and emits _conformance, _machine, _kinds, _emulate, test_properties, and enforces unconditional policy lint", async () => {
    const specMd = [
      "# Jobs",
      "",
      "## Rules",
      "",
      "### Types and transitions",
      "",
      "```quint",
      "type Role = Admin | User",
      "type Tag = Urgent | Normal",
      "type Item = { id: str, count: int }",
      "type SecretToken = str",
      "type JobState = { tags: Set[Tag], items: List[Item], total: int, token: str }",
      "pure val initial: JobState = { tags: Set(Urgent, Normal), items: List({ id: \"a\", count: 1 }), total: 0, token: \"\" }",
      "pure val maxTotal: int = 9007199254740991",
      "pure def alwaysTotalNonNeg(s: JobState): bool = s.total >= 0",
      "pure def stepTotalMonotonic(before: JobState, after: JobState): bool = after.total >= before.total",
      "pure def canAdd(s: JobState, id: str, count: int, by: Role): bool = by == Admin and count > 0 and count <= maxTotal - s.total",
      "pure def add(s: JobState, id: str, count: int, by: Role): JobState = { ...s, items: s.items.append({ id: id, count: count }), total: s.total + count }",
      "```",
      "",
    ].join("\n");
    const spec = parseSpec("", "spec/jobs.md", specMd);
    const models = await compileSpecs([spec]);
    const jobsModel = models.get("jobs")!;
    models.set("jobs", {
      ...jobsModel,
      ir: {
        ...jobsModel.ir,
        evaluatedInstances: [
          {
            name: "addRoute",
            kind: "endpoint",
            typeName: "Endpoint",
            value: { method: "Post", path: "/api/jobs/:id/add", does: "add", as: "Admin" },
          },
          {
            name: "stateRoute",
            kind: "endpoint",
            typeName: "Endpoint",
            value: { method: "Get", path: "/api/jobs/:id", does: "", as: "" },
          },
        ],
      },
    });
    const ownerDir = makeTempDir("vs-py-parity-");
    fs.mkdirSync(path.join(ownerDir, "emulators"), { recursive: true });
    fs.writeFileSync(
      path.join(ownerDir, "emulators", "manifest.json"),
      JSON.stringify({
        version: 1,
        entries: [{ service: "telemetry", kind: "http", provider: "vibestack-custom", baseUrlEnv: "TELEMETRY_URL", files: [], status: "verified", contractHash: "def" }],
      }),
      "utf8",
    );
    const owner = defaultPythonOwner();
    writeEmittedFiles(ownerDir, {
      root: ownerDir,
      ownerDir,
      namespace: "jobs-py",
      owner,
      specs: [spec],
      models,
      needed: ["jobs"],
    });

    expect(fs.existsSync(path.join(ownerDir, "gen", "_conformance.py"))).toBe(true);
    expect(fs.existsSync(path.join(ownerDir, "gen", "jobs_conformance.py"))).toBe(true);
    expect(fs.existsSync(path.join(ownerDir, "gen", "jobs_machine.py"))).toBe(true);
    expect(fs.existsSync(path.join(ownerDir, "gen", "jobs_kinds.py"))).toBe(true);
    expect(fs.existsSync(path.join(ownerDir, "gen", "_emulate.py"))).toBe(true);
    expect(fs.existsSync(path.join(ownerDir, "gen", "test_properties.py"))).toBe(true);

    await runRuff(ownerDir, "gen");

    const script = [
      "import asyncio, io, json, os, tempfile",
      "from dataclasses import replace",
      "from pathlib import Path",
      "import pytest",
      "from gen import jobs, jobs_machine, jobs_kinds, _conformance, _emulate",
      "from gen._machine import Secret, authenticated, to_wire",
      "",
      "# Bug 1: frozenset of frozen dataclasses sorts deterministically without TypeError",
      "enc = jobs.encode_state(jobs.initial)",
      "assert len(enc['tags']) == 2",
      "assert json.dumps(to_wire(jobs.initial))",
      "assert json.dumps(to_wire(frozenset([jobs.Item(id='b', count=2), jobs.Item(id='a', count=1)])))",
      "assert jobs.parse_state(enc) == jobs.initial",
      "",
      "at_limit = jobs.add(jobs.initial, 'boundary', jobs.maxTotal, 'Admin')",
      "assert jobs.parse_state(jobs.encode_state(at_limit)) == at_limit",
      "over_limit = jobs.Event_add(id='overflow', count=1)",
      "assert not jobs.enabled(at_limit, over_limit, 'Admin')",
      "assert jobs.step(at_limit, over_limit, 'Admin') == at_limit",
      "with pytest.raises(OverflowError):",
      "    jobs.add(at_limit, 'overflow', 1, 'Admin')",
      "with pytest.raises(OverflowError):",
      "    jobs.encode_state(replace(at_limit, total=jobs.maxTotal + 1))",
      "",
      "# Bug 2: STATE_ADAPTER validates inv() AND accepts already-constructed State instances",
      "assert jobs.STATE_ADAPTER is not None",
      "assert jobs.STATE_ADAPTER.validate_python(jobs.initial) == jobs.initial",
      "try:",
      "    jobs.STATE_ADAPTER.validate_python({**enc, 'total': -5})",
      "    raise AssertionError('STATE_ADAPTER accepted inv-violating state')",
      "except Exception:",
      "    pass",
      "",
      "# Bug 3: Secret.__get_pydantic_core_schema__ uses is_instance_schema (rejects raw str)",
      "from pydantic import TypeAdapter, ValidationError",
      "sec_adapter = TypeAdapter(Secret[str])",
      "try:",
      "    sec_adapter.validate_python('raw-plaintext')",
      "    raise AssertionError('Secret accepted raw str')",
      "except ValidationError:",
      "    pass",
      "sec_obj = Secret('top-secret', 'SecretToken')",
      "assert sec_adapter.validate_python(sec_obj) == sec_obj",
      "",
      "# Machine + JsonFileStore + ADMITS enforcement + AsyncMachine events()",
      "with tempfile.TemporaryDirectory() as td:",
      "    store = jobs_machine.JsonFileStore(Path(td) / 'state.json')",
      "    m = jobs_machine.Machine(store=store)",
      "    bad_res = m.send(jobs.Event_add(id='c', count=3), authenticated('User'))",
      "    assert isinstance(bad_res, jobs_machine.Err) and isinstance(bad_res.error, jobs_machine.NotAdmitted)",
      "    ok_res = m.send(jobs.Event_add(id='c', count=3), authenticated('Admin'))",
      "    assert isinstance(ok_res, jobs_machine.Ok) and ok_res.value.state.total == 3",
      "    reopened = jobs_machine.Machine.open(store)",
      "    assert isinstance(reopened, jobs_machine.Ok) and reopened.value.get().total == 3",
      "",
      "async def test_async():",
      "    am = jobs_machine.AsyncMachine()",
      "    seen = []",
      "    async def consume():",
      "        async for st in am.events():",
      "            seen.append(st.total)",
      "            break",
      "    task = asyncio.create_task(consume())",
      "    await asyncio.sleep(0)",
      "    res = await am.send(jobs.Event_add(id='d', count=4), authenticated('Admin'))",
      "    assert isinstance(res, jobs_machine.Ok)",
      "    await task",
      "    assert seen == [4]",
      "asyncio.run(test_async())",
      "",
      "# JSONL v2 ConformanceDriver",
      "class SyncDriver:",
      "    def reset(self, keys=None):",
      "        self.m = jobs_machine.Machine()",
      "        return jobs.encode_state(self.m.get())",
      "    def dispatch(self, key, event, by=None):",
      "        res = self.m.receive(event, authenticated(by))",
      "        return 'accepted' if isinstance(res, jobs_machine.Ok) else 'refused'",
      "    def observe(self, key):",
      "        return jobs.encode_state(self.m.get())",
      "inp = io.StringIO('{}\\n' + json.dumps({'event': {'type': 'add', 'id': 'x', 'count': 5}, 'by': 'Admin'}) + '\\n' + json.dumps({'raw': {'type': 'bad'}, 'by': 'Admin'}) + '\\n' + json.dumps({'op': 'close'}) + '\\n')",
      "out = io.StringIO()",
      "_conformance.run_driver(SyncDriver(), stdin=inp, stdout=out)",
      "lines = [json.loads(l) for l in out.getvalue().splitlines() if l.strip()]",
      "assert len(lines) == 3",
      "assert lines[1]['outcome'] == 'accepted' and lines[1]['state']['total'] == 5",
      "assert lines[2]['outcome'] == 'refused' and lines[2]['state']['total'] == 5",
      "for line in lines:",
      "    assert set(line.keys()) <= {'state', 'out', 'receipts', 'outcome'}",
      "",
      "# Kinds & emulate helpers",
      "assert len(jobs_kinds.ENDPOINTS) == 2",
      "assert jobs_kinds.ADD_ROUTE.fastapi_path == '/api/jobs/{id}/add'",
      "os.environ['VIBESTACK_EMULATE_TELEMETRY_URL'] = 'http://127.0.0.1:9999'",
      "assert _emulate.telemetry_url('http://real.example') == 'http://127.0.0.1:9999'",
      "del os.environ['VIBESTACK_EMULATE_TELEMETRY_URL']",
      "assert _emulate.telemetry_url('http://real.example') == 'http://real.example'",
      "print('PYTHON_PARITY_OK')",
    ].join("\n");
    expect((await runPython(ownerDir, script)).trim()).toBe("PYTHON_PARITY_OK");

    const mem = makeMemory(ownerDir);
    const propTests = await pythonTarget.runTests!({
      root: ownerDir,
      ownerDir,
      dirPrefix: "",
      owner,
      specs: [spec],
      mode: "normal",
      fresh: true,
      memory: mem,
    });
    expect(propTests?.ok, propTests?.detail).toBe(true);

    const traces: Step[][] = [[{ state: { tags: ["Normal", "Urgent"], items: [{ id: "a", count: 1 }], total: 0, token: "" } }]];
    const r1 = await pythonTarget.replay!({ root: ownerDir, ownerDir, owner, spec, model: models.get("jobs")!, traces, wireRoundtrip: true, memory: mem });
    expect(r1.ok, r1.detail).toBe(true);
    const r2 = await pythonTarget.replay!({ root: ownerDir, ownerDir, owner, spec, model: models.get("jobs")!, traces, wireRoundtrip: true, memory: mem });
    expect(r2.ok).toBe(true);
    expect(r2.summary).toContain("cached");

    fs.mkdirSync(path.join(ownerDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(ownerDir, "src", "bad.py"), "def danger(x: str) -> object:\n    return eval(x)\n", "utf8");
    const policyFail = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
    expect(policyFail?.ok).toBe(false);
    expect(policyFail?.detail).toContain("python/safety");
  });

  it.concurrent("uses PYTHONPYCACHEPREFIX, PEP 562 lazy imports, batched direct-python replay, ty/basedpyright, pyrightconfig.json, and kind-scoped fingerprints", async () => {
    const counterMd = [
      "# Counter",
      "",
      "## Rules",
      "",
      "### Count",
      "",
      "```quint",
      "type State = { n: int }",
      "pure val initial: State = { n: 0 }",
      "pure def alwaysNonNeg(s: State): bool = s.n >= 0",
      "pure def inc(s: State): State = { n: s.n + 1 }",
      "```",
      "",
    ].join("\n");
    const flagMd = [
      "# Flag",
      "",
      "## Rules",
      "",
      "### Toggle",
      "",
      "```quint",
      "type State = { on: bool }",
      "pure val initial: State = { on: false }",
      "pure def alwaysTrue(s: State): bool = true",
      "pure def toggle(s: State): State = { on: not(s.on) }",
      "```",
      "",
    ].join("\n");
    const counterSpec = parseSpec("", "spec/counter.md", counterMd);
    const flagSpec = parseSpec("", "spec/flag.md", flagMd);
    const specs = [counterSpec, flagSpec];
    const models = await compileSpecs(specs);
    const ownerDir = makeTempDir("vs-py-opt-");
    const owner = defaultPythonOwner();
    writeEmittedFiles(ownerDir, {
      root: ownerDir,
      ownerDir,
      namespace: "opt-py",
      owner,
      specs,
      models,
      needed: ["counter", "flag"],
    });

    // 1. PYTHONPYCACHEPREFIX replaces PYTHONDONTWRITEBYTECODE
    const env = buildPythonEnv(ownerDir);
    expect(env.PYTHONDONTWRITEBYTECODE).toBeUndefined();
    expect(env.PYTHONPYCACHEPREFIX).toBe(path.join(ownerDir, ".spec-cache", "pycache"));

    // 2. PEP 562 lazy gen/__init__.py + lazy STATE_ADAPTER + deterministic Hypothesis + zero type:ignore in _conformance.py
    const initPy = fs.readFileSync(path.join(ownerDir, "gen", "__init__.py"), "utf8");
    expect(initPy).toContain("def __getattr__(name: str)");
    expect(initPy).toContain("if TYPE_CHECKING:");
    const counterPy = fs.readFileSync(path.join(ownerDir, "gen", "counter.py"), "utf8");
    expect(counterPy).toContain("def __getattr__(name: str)");
    expect(counterPy).toContain("def _build_adapters()");
    const propsPy = fs.readFileSync(path.join(ownerDir, "gen", "test_properties.py"), "utf8");
    expect(propsPy).toContain("derandomize=True");
    expect(propsPy).toContain("database=None");
    const confPy = fs.readFileSync(path.join(ownerDir, "gen", "_conformance.py"), "utf8");
    expect(confPy).not.toContain("# type: ignore");

    const lazyCheck = await runPython(
      ownerDir,
      [
        "import sys",
        "import gen._machine",
        "assert 'gen.counter' not in sys.modules",
        "assert 'gen.flag' not in sys.modules",
        "from gen import counter",
        "assert 'gen.counter' in sys.modules",
        "assert 'gen.flag' not in sys.modules",
        "assert counter.initial.n == 0",
        "print('LAZY_OK')",
      ].join("\n"),
    );
    expect(lazyCheck.trim()).toBe("LAZY_OK");

    // 3. Batched direct-python3 replay across 2 specs in a single invocation
    const mem = makeMemory(ownerDir);
    const batchResults = await replayPythonBatch([
      {
        root: ownerDir,
        ownerDir,
        owner,
        spec: counterSpec,
        model: models.get("counter")!,
        traces: [[{ state: { n: 0 } }, { event: { type: "inc" } as Step["event"], state: { n: 1 } }]],
        wireRoundtrip: true,
        memory: mem,
      },
      {
        root: ownerDir,
        ownerDir,
        owner,
        spec: flagSpec,
        model: models.get("flag")!,
        traces: [[{ state: { on: false } }, { event: { type: "toggle" } as Step["event"], state: { on: true } }]],
        wireRoundtrip: true,
        memory: mem,
      },
    ]);
    expect(batchResults).toHaveLength(2);
    expect(batchResults[0]?.ok, batchResults[0]?.detail).toBe(true);
    expect(batchResults[1]?.ok, batchResults[1]?.detail).toBe(true);

    // 4. kind-scoped fingerprints: test edits don't invalidate driver; driver edits don't invalidate tests
    fs.mkdirSync(path.join(ownerDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(ownerDir, "tests", "drivers"), { recursive: true });
    fs.writeFileSync(path.join(ownerDir, "src", "app.py"), "def ok() -> int:\n    return 1\n", "utf8");
    fs.writeFileSync(path.join(ownerDir, "tests", "test_app.py"), "def test_ok() -> None:\n    assert True\n", "utf8");
    fs.writeFileSync(path.join(ownerDir, "tests", "drivers", "counter.py"), "DRIVER = 1\n", "utf8");

    const drvFp1 = pythonTarget.inputFingerprint!(ownerDir, "driver", "normal");
    const tstFp1 = pythonTarget.inputFingerprint!(ownerDir, "tests", "normal");
    fs.writeFileSync(path.join(ownerDir, "tests", "test_app.py"), "def test_ok() -> None:\n    x = 1\n    assert x == 1\n", "utf8");
    expect(pythonTarget.inputFingerprint!(ownerDir, "driver", "normal")).toBe(drvFp1);
    expect(pythonTarget.inputFingerprint!(ownerDir, "tests", "normal")).not.toBe(tstFp1);

    for (const file of ["src/index.html", "src/main.js", "src/style.css", "pytest.toml", "tests/pytest.ini", ".pytest.ini", "tests/pyproject.toml", "tox.ini"]) {
      const beforeAsset = pythonTarget.inputFingerprint!(ownerDir, "tests", "normal");
      fs.writeFileSync(path.join(ownerDir, file), "");
      expect(pythonTarget.inputFingerprint!(ownerDir, "tests", "normal")).not.toBe(beforeAsset);
      expect(pythonTarget.fastStamps!(ownerDir, ownerDir).some(([f]) => f === file)).toBe(true);
      expect(collectTargetFastStamps("python", ownerDir, ownerDir).some(([f]) => f === file)).toBe(true);
    }
    const tstFp2 = pythonTarget.inputFingerprint!(ownerDir, "tests", "normal");
    fs.writeFileSync(path.join(ownerDir, "tests", "drivers", "counter.py"), "DRIVER = 2\n", "utf8");
    expect(pythonTarget.inputFingerprint!(ownerDir, "tests", "normal")).toBe(tstFp2);
    expect(pythonTarget.inputFingerprint!(ownerDir, "driver", "normal")).not.toBe(drvFp1);

    // 5. pyrightconfig.json respected (no CLI dir args passed), plus ty and basedpyright modes
    const venvBin = path.join(ownerDir, ".venv", "bin");
    fs.mkdirSync(venvBin, { recursive: true });
    const pyrightArgsLog = path.join(ownerDir, "pyright-args.txt");
    fs.writeFileSync(
      path.join(venvBin, "pyright"),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pyright 1.1.400"; exit 0; fi\nprintf '%s' "$*" > "${pyrightArgsLog}"\nexit 0\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(ownerDir, "pyrightconfig.json"),
      JSON.stringify({ include: ["src", "tests", "gen"], typeCheckingMode: "strict" }),
      "utf8",
    );
    const tcPyright = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
    expect(tcPyright?.ok, tcPyright?.detail).toBe(true);
    expect(fs.readFileSync(pyrightArgsLog, "utf8")).toBe("");

    const tyArgsLog = path.join(ownerDir, "ty-args.txt");
    fs.writeFileSync(
      path.join(venvBin, "ty"),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "ty 1.0.0"; exit 0; fi\nprintf '%s' "$*" > "${tyArgsLog}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const tyOwner: ResolvedOwnerConfig = {
      ...owner,
      stages: { ...owner.stages, types: "ty" as ResolvedOwnerConfig["stages"]["types"] },
    };
    const tcTy = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner: tyOwner, memory: makeMemory(ownerDir) });
    expect(tcTy?.ok, tcTy?.detail).toBe(true);
    expect(tcTy?.summary).toContain("ty");
    const tyArgs = fs.readFileSync(tyArgsLog, "utf8");
    expect(tyArgs).toContain("check --python .venv");
    expect(tyArgs).toContain("gen");

    const bpArgsLog = path.join(ownerDir, "bp-args.txt");
    fs.writeFileSync(
      path.join(venvBin, "basedpyright"),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "basedpyright 1.28.0"; exit 0; fi\nprintf '%s' "$*" > "${bpArgsLog}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const bpOwner: ResolvedOwnerConfig = {
      ...owner,
      stages: { ...owner.stages, types: "basedpyright" as ResolvedOwnerConfig["stages"]["types"] },
    };
    const tcBp = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner: bpOwner, memory: makeMemory(ownerDir) });
    expect(tcBp?.ok, tcBp?.detail).toBe(true);
    expect(tcBp?.summary).toContain("basedpyright");
    expect(fs.readFileSync(bpArgsLog, "utf8")).toBe("");
  });

  it.concurrent("requires CrossHair to confirm real contract conditions, including after cache invalidation", async ({ skip }) => {
    const ownerDir = makeTempDir("vs-py-crosshair-");
    const version = await runCommandAsync("crosshair", ["check", "--help"], { cwd: ownerDir });
    if (version.missing) skip();
    expect(version.status, version.stderr).toBe(0);
    fs.writeFileSync(path.join(ownerDir, "vibestack.json"), JSON.stringify({ defaults: { lang: "python" }, stages: { verify: "crosshair" } }));
    const { checkTargetToolchains } = await import("../../doctor.ts");
    const checks = await checkTargetToolchains(ownerDir);
    expect(checks.find((item) => item.name === "crosshair")?.status).toBe("ok");
    const base = defaultPythonOwner();
    const owner: ResolvedOwnerConfig = { ...base, stages: { ...base.stages, verify: "crosshair" } };
    const memory = makeMemory(ownerDir);
    const verify = () => pythonTarget.verify!({ root: ownerDir, ownerDir, dirPrefix: "", owner, specs: [], models: new Map(), memory });
    expect((await verify())?.ok).toBe(false);
    const app = path.join(ownerDir, "app.py");
    fs.writeFileSync(app, "def square(x: int) -> int:\n    return x * x\n");
    const unchecked = await verify();
    expect(unchecked?.ok).toBe(false);
    expect(unchecked?.detail).toContain("no checkable functions");
    expect(unchecked?.detail).toContain("#@ ensures");
    const valid = 'def plus(x: int) -> int:\n    """post: _ > x"""\n    return x + 1\n';
    fs.writeFileSync(app, valid);
    const confirmed = await verify();
    expect(confirmed?.ok, confirmed?.detail).toBe(true);
    expect(confirmed?.summary).toContain("confirmed 1");
    expect((await verify())?.summary).toBe(confirmed?.summary);
    fs.appendFileSync(app, '\ndef impossible(x: int) -> int:\n    """pre: x > x\n    post: _ == x"""\n    return x\n');
    const vacuous = await verify();
    expect(vacuous?.ok).toBe(false);
    expect(vacuous?.detail).toContain("Unable to meet precondition");
    fs.writeFileSync(app, valid.replace("x + 1", "x - 1"));
    const wrong = await verify();
    expect(wrong?.ok).toBe(false);
    expect(wrong?.detail).toContain("false when calling plus");
  });

  it.concurrent("checks every Dafny #@ postcondition on the actual Python function alongside native CrossHair contracts", async ({ skip }) => {
    const root = makeTempDir("vs-py-contracts-");
    const version = await runCommandAsync("crosshair", ["check", "--help"], { cwd: root });
    if (version.missing) skip();
    expect(version.status, version.stderr).toBe(0);
    const ownerDir = path.join(root, "apps", "api");
    const src = path.join(ownerDir, "src");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(root, "vibestack.json"), JSON.stringify({ spec: { owners: { api: { dir: "apps/api", lang: "python" } } } }));
    fs.writeFileSync(path.join(ownerDir, "pyproject.toml"), '[project]\nname = "api"\n');
    const base = defaultPythonOwner();
    const owner: ResolvedOwnerConfig = { ...base, stages: { ...base.stages, verify: "crosshair" } };
    const memory = makeMemory(root);
    const verify = (srcFiles?: readonly SrcFile[]) => pythonTarget.verify!({ root, ownerDir, dirPrefix: "apps/api/", owner, specs: [], models: new Map(), memory, srcFiles });
    const file = path.join(src, "limits.py");
    const valid = [
      "def increase(_: int, /) -> int:",
      "    #@ requires _ >= 0",
      "    #@ ensures result > _",
      "    #@ ensures result == _ + 1",
      "    return _ + 1",
      "",
    ].join("\n");
    fs.writeFileSync(file, valid);
    const snapshot = readSrc(root);
    const confirmed = await verify(snapshot);
    expect(confirmed?.ok, confirmed?.detail).toBe(true);
    expect(confirmed?.summary).toContain("confirmed 2");
    expect(confirmed?.detail).toContain("apps/api/src/limits.py:3");
    expect(confirmed?.detail).toContain("apps/api/src/limits.py:4");
    expect(confirmed?.detail).not.toContain("vibestack_contract_");
    const added = path.join(src, "extra.py");
    fs.writeFileSync(added, valid.replace("result > _", "False"));
    expect(await verify(snapshot)).toMatchObject({ ok: false, cacheable: false, summary: expect.stringContaining("apps/api/src/extra.py changed") });
    fs.unlinkSync(added);
    fs.writeFileSync(path.join(src, "native.py"), 'def plus(x: int) -> int:\n    """post: _ > x"""\n    return x + 1\n');
    const combined = await verify();
    expect(combined?.ok, combined?.detail).toBe(true);
    expect(combined?.summary).toContain("confirmed 3");
    fs.writeFileSync(file, valid.replace("return _ + 1", "return _ + 2"));
    expect(await verify(snapshot)).toMatchObject({ ok: false, cacheable: false, summary: expect.stringContaining("apps/api/src/limits.py changed") });
    const wrong = await verify();
    expect(wrong?.ok).toBe(false);
    expect(wrong?.detail).toContain("apps/api/src/limits.py:4: error: false when calling");
    fs.writeFileSync(file, valid.replace("_ >= 0", "_ > _"));
    const impossible = await verify();
    expect(impossible?.ok).toBe(false);
    expect(impossible?.detail).toContain("apps/api/src/limits.py:2");
    expect(impossible?.detail).toContain("Unable to meet precondition");
    expect(fs.readdirSync(src).sort()).toEqual(["limits.py", "native.py"]);
  }, 180_000);

  it("enforces uv lock --check on frozen and runs optional pip-audit with skip and offline handling", async () => {
    const ownerDir = makeTempDir("vs-py-sec-audit-");
    fs.mkdirSync(path.join(ownerDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(ownerDir, "src", "app.py"), "def ok() -> int:\n    return 1\n", "utf8");
    fs.writeFileSync(
      path.join(ownerDir, "pyproject.toml"),
      '[project]\nname = "audit-demo"\nversion = "0.1.0"\nrequires-python = ">=3.12"\ndependencies = []\n',
      "utf8",
    );

    const venvBin = path.join(ownerDir, ".venv", "bin");
    fs.mkdirSync(venvBin, { recursive: true });
    fs.writeFileSync(
      path.join(venvBin, "pyright"),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pyright 1.1.400"; exit 0; fi\nexit 0\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(venvBin, "ruff"),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "ruff 0.11.0"; exit 0; fi\nexit 0\n',
      { mode: 0o755 },
    );

    const owner = defaultPythonOwner();
    const lockPath = path.join(ownerDir, "uv.lock");
    const mockUvBinDir = makeTempDir("vs-py-uv-bin-");
    const origPath = process.env.PATH ?? "";
    const uvArgsLog = path.join(ownerDir, "uv-args.txt");
    const fakeUv = path.join(mockUvBinDir, "uv");
    const fakePipAudit = path.join(venvBin, "pip-audit");
    const site = path.join(ownerDir, ".venv/lib/python3.13/site-packages");
    fs.mkdirSync(site, { recursive: true });
    const verifyAudit = () => pythonTarget.verify!({
      root: ownerDir, ownerDir, dirPrefix: "", specs: [], models: new Map(), memory: makeMemory(ownerDir),
      owner: { ...owner, stages: { ...owner.stages, verify: "audit" } },
    });

    try {
      process.env.PATH = `${mockUvBinDir}${path.delimiter}${origPath}`;
      fs.writeFileSync(lockPath, "version = 1\n", "utf8");

      // 1. frozen: true runs `uv lock --check` and succeeds when lockfile matches
      fs.writeFileSync(
        fakeUv,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "uv 0.7.0-mock"; exit 0; fi\nprintf '%s' "$*" > "${uvArgsLog}"\nexit 0\n`,
        { mode: 0o755 },
      );
      const tcFrozenOk = await pythonTarget.typecheck({
        root: ownerDir,
        ownerDir,
        dirPrefix: "",
        owner,
        memory: makeMemory(ownerDir),
        frozen: true,
      } as Parameters<typeof pythonTarget.typecheck>[0]);
      expect(tcFrozenOk?.ok, tcFrozenOk?.detail).toBe(true);
      expect(tcFrozenOk?.summary).toContain("uv-lock");
      expect(fs.readFileSync(uvArgsLog, "utf8")).toBe("lock --check");

      // 2. frozen: true fails when `uv lock --check` reports drift
      fs.writeFileSync(
        fakeUv,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "uv 0.7.1-mock"; exit 0; fi\necho "The lockfile at `uv.lock` needs to be updated" >&2\nexit 1\n',
        { mode: 0o755 },
      );
      const tcFrozenDrift = await pythonTarget.typecheck({
        root: ownerDir,
        ownerDir,
        dirPrefix: "",
        owner,
        memory: makeMemory(ownerDir),
        frozen: true,
      } as Parameters<typeof pythonTarget.typecheck>[0]);
      expect(tcFrozenDrift?.ok).toBe(false);
      expect(tcFrozenDrift?.detail).toContain("[uv-lock]");
      expect(tcFrozenDrift?.detail).toContain("vibestack check --only types --frozen");

      // 3. pip-audit reporting vulnerability fails typecheck
      fs.writeFileSync(
        fakePipAudit,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pip-audit 2.9.0-mock"; exit 0; fi\necho "Found 1 known vulnerability in 1 package: CVE-2026-1234" >&2\nexit 1\n',
        { mode: 0o755 },
      );
      const tcAuditFail = await pythonTarget.typecheck({
        root: ownerDir,
        ownerDir,
        dirPrefix: "",
        owner,
        memory: makeMemory(ownerDir),
      });
      expect(tcAuditFail?.ok).toBe(false);
      expect(tcAuditFail?.detail).toContain("[pip-audit]");
      expect(tcAuditFail?.detail).toContain("CVE-2026-1234");
      expect((await verifyAudit())?.ok).toBe(false);

      // 4. stages.audit = "skip" skips pip-audit
      const skipAuditOwner: ResolvedOwnerConfig = {
        ...owner,
        stages: { ...owner.stages, audit: "skip" } as ResolvedOwnerConfig["stages"],
      };
      const tcAuditSkip = await pythonTarget.typecheck({
        root: ownerDir,
        ownerDir,
        dirPrefix: "",
        owner: skipAuditOwner,
        memory: makeMemory(ownerDir),
      });
      expect(tcAuditSkip?.ok, tcAuditSkip?.detail).toBe(true);

      // 5. pip-audit offline error gracefully skips
      fs.writeFileSync(
        fakePipAudit,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pip-audit 2.9.1-mock"; exit 0; fi\necho "ConnectionError: Failed to establish a new connection" >&2\nexit 1\n',
        { mode: 0o755 },
      );
      const tcAuditOffline = await pythonTarget.typecheck({
        root: ownerDir,
        ownerDir,
        dirPrefix: "",
        owner,
        memory: makeMemory(ownerDir),
      });
      expect(tcAuditOffline?.ok, tcAuditOffline?.detail).toBe(true);
      expect(tcAuditOffline?.cacheable).toBe(false);
      expect(tcAuditOffline?.summary).toContain("pip-audit skipped while offline");
      expect((await verifyAudit())?.ok).toBe(false);

      // 6. pip-audit clean pass includes pip-audit in summary
      fs.writeFileSync(
        fakePipAudit,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pip-audit 2.9.2-mock"; exit 0; fi\n[ "$1" = "--path" ] && [ "$2" = "${site}" ] || exit 2\necho "No known vulnerabilities found"\nexit 0\n`,
        { mode: 0o755 },
      );
      const tcAuditOk = await pythonTarget.typecheck({
        root: ownerDir,
        ownerDir,
        dirPrefix: "",
        owner,
        memory: makeMemory(ownerDir),
      });
      expect(tcAuditOk?.ok, tcAuditOk?.detail).toBe(true);
      expect(tcAuditOk?.summary).toContain("pip-audit");
      expect(tcAuditOk?.cacheable).toBe(false);
      expect(await verifyAudit()).toMatchObject({ ok: true, cacheable: false });
      process.env.PATH = mockUvBinDir;
      fs.unlinkSync(path.join(venvBin, "pyright"));
      fs.unlinkSync(path.join(venvBin, "ruff"));
      fs.writeFileSync(fakeUv, '#!/bin/sh\necho "error: Failed to spawn checker" >&2\nexit 2\n', { mode: 0o755 });
      const absent = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
      expect(absent?.ok).toBe(false);
      expect(absent?.detail).toContain("uv add --dev pyright");
      expect(absent?.detail).toContain("uv add --dev ruff");
      expect(absent?.detail).toContain("vibestack check --only types");
      expect(absent?.detail).not.toContain("skip");
    } finally {
      process.env.PATH = origPath;
    }
  });

  it.concurrent("enforces hasSecretInState TypeError, AsyncMachineStore, step_inv via/out, structured replay decoding, loud hypothesis check, and Semgrep rules", async () => {
    const numSpec = parseSpec("", "spec/num.md", fs.readFileSync(STD_NUM_PATH, "utf8"));
    const richMd = [
      "# Escrow",
      "",
      "## Rules",
      "",
      "### Secret vault with via/out step rule and structured law",
      "",
      "```quint",
      'import num.* from "./num"',
      "",
      "type SecretPin = str",
      "type Note = { tag: str, wei: U256 }",
      "type EvOut = Logged({ amount: int, pin: SecretPin })",
      "type EscrowState = { balance: int, pin: SecretPin }",
      "type EscrowStep = { state: EscrowState, out: List[EvOut] }",
      'pure val initial: EscrowState = { balance: 0, pin: "" }',
      "pure def alwaysNonNeg(s: EscrowState): bool = s.balance >= 0",
      "pure def stepViaOut(before: EscrowState, via: str, after: EscrowState, out: List[EvOut]): bool =",
      '  if (via == "deposit") after.balance > before.balance and out.length() == 1 else after.balance == before.balance',
      "pure def canDeposit(s: EscrowState, amount: int): bool = amount > 0",
      "pure def deposit(s: EscrowState, amount: int): EscrowStep = {",
      "  state: { ...s, balance: s.balance + amount },",
      "  out: List(Logged({ amount: amount, pin: s.pin })),",
      "}",
      "pure def setPin(s: EscrowState, pin: SecretPin): EscrowState = { ...s, pin: pin }",
      'pure val nValues = Set({ tag: "a", wei: 1 })',
      "pure def lawNoteWeiNonNeg(n: Note): bool = n.wei >= 0",
      "```",
      "",
    ].join("\n");
    const escrowSpec = parseSpec("", "spec/escrow.md", richMd);
    const publicMd = [
      "# Meter",
      "",
      "## Rules",
      "",
      "### Public counter for AsyncMachineStore",
      "",
      "```quint",
      "type MeterState = { ticks: int }",
      "pure val initial: MeterState = { ticks: 0 }",
      "pure def alwaysNonNeg(s: MeterState): bool = s.ticks >= 0",
      "pure def tick(s: MeterState): MeterState = { ticks: s.ticks + 1 }",
      "```",
      "",
    ].join("\n");
    const meterSpec = parseSpec("", "spec/meter.md", publicMd);
    const specs = [numSpec, escrowSpec, meterSpec];
    const models = await compileSpecs(specs);
    const ownerDir = makeTempDir("vs-py-parity-strict-");
    const owner = defaultPythonOwner();
    writeEmittedFiles(ownerDir, {
      root: ownerDir,
      ownerDir,
      namespace: "escrow-py",
      owner,
      specs,
      models,
      needed: ["num", "escrow", "meter"],
    });

    await runRuff(ownerDir, "gen");
    await runStrictPyrightOnGen(ownerDir);

    const semgrepYml = fs.readFileSync(path.join(ownerDir, "gen", "_vibestack.semgrep.yml"), "utf8");
    expect(semgrepYml).toContain('- "**/egress.py"');
    expect(semgrepYml).toContain('- "**/*_egress.py"');
    expect(semgrepYml).toContain("declassify(?:To|_)[A-Za-z0-9_]+");
    expect(semgrepYml).toContain("cast(Secret[$T], ...)");
    expect(semgrepYml).toContain("object.__delattr__(...)");
    expect(semgrepYml).toContain("object.__new__(...)");

    const script = [
      "import asyncio, importlib.util, sys",
      "from pathlib import Path",
      "import pytest",
      "from gen import escrow, escrow_machine, meter, meter_machine, test_replay",
      "",
      "# 1. hasSecretInState raises TypeError on Machine/AsyncMachine store attach or open",
      "with pytest.raises(TypeError, match='Secret'):",
      "    escrow_machine.Machine(store=escrow_machine.MemoryStore())",
      "with pytest.raises(TypeError, match='Secret'):",
      "    escrow_machine.Machine.open(escrow_machine.MemoryStore())",
      "with pytest.raises(TypeError, match='Secret'):",
      "    escrow_machine.AsyncMachine(store=escrow_machine.AsyncMemoryStore())",
      "async def check_async_secret_and_store() -> None:",
      "    with pytest.raises(TypeError, match='Secret'):",
      "        await escrow_machine.AsyncMachine.open(escrow_machine.AsyncMemoryStore())",
      "    astore = meter_machine.AsyncMemoryStore()",
      "    am = meter_machine.AsyncMachine(store=astore, key='k1')",
      "    res = await am.send(meter.Event_tick())",
      "    assert isinstance(res, meter_machine.Ok) and res.value.state.ticks == 1",
      "    reopened = await meter_machine.AsyncMachine.open(astore, key='k1')",
      "    assert isinstance(reopened, meter_machine.Ok) and (await reopened.value.get()).ticks == 1",
      "asyncio.run(check_async_secret_and_store())",
      "",
      "# 2. step_inv enforces via/out rules when provided",
      "ev_dep = escrow.Event_deposit(amount=5)",
      "stepped = escrow.step(escrow.initial, ev_dep)",
      "assert escrow.step_inv(escrow.initial, stepped.state, via='deposit', out=stepped.out)",
      "assert not escrow.step_inv(escrow.initial, stepped.state, via='deposit', out=())",
      "assert not escrow.step_inv(escrow.initial, stepped.state, via='setPin', out=())",
      "with pytest.raises(TypeError, match='Secret'):",
      "    escrow.encode_out(stepped.out)",
      "transfer = {'event': {'type': 'deposit', 'amount': 5}, 'state': {'balance': 5, 'pin': ''}, 'out': [{'tag': 'Logged', 'amount': 5, 'pin': ''}]}",
      "payments = [{'state': {'balance': 0, 'pin': ''}}, transfer]",
      "test_replay._replay_trace('escrow', payments, roundtrip=True)",
      "transfer['out'][0]['pin'] = 'private'",
      "with pytest.raises(AssertionError, match='output mismatch') as failure:",
      "    test_replay._replay_trace('escrow', payments, roundtrip=True)",
      "assert 'private' not in str(failure.value)",
      "",
      "# 3. Structured replay decoding decodes Note with U256 wide int",
      "law_trace = [",
      "    {'state': {'balance': 0, 'pin': ''}},",
      "    {'law': {'name': 'lawNoteWeiNonNeg', 'args': {'n': {'tag': 'ok', 'wei': '1000000000000000000000000'}}}, 'lawsHold': True},",
      "]",
      "test_replay._replay_trace('escrow', law_trace, roundtrip=False)",
      "",
      "# 4. test_properties fails loudly when hypothesis is absent",
      "class _BlockHypothesis:",
      "    def find_spec(self, fullname: str, path: object = None, target: object = None) -> None:",
      "        if fullname == 'hypothesis' or fullname.startswith('hypothesis.'):",
      "            raise ImportError('blocked hypothesis for test')",
      "blocker = _BlockHypothesis()",
      "saved = {k: sys.modules.pop(k) for k in list(sys.modules) if k == 'hypothesis' or k.startswith('hypothesis.')}",
      "sys.meta_path.insert(0, blocker)",
      "try:",
      "    spec_obj = importlib.util.spec_from_file_location('gen._test_props_missing_hyp', Path('gen/test_properties.py'))",
      "    assert spec_obj is not None and spec_obj.loader is not None",
      "    mod_obj = importlib.util.module_from_spec(spec_obj)",
      "    with pytest.raises(ImportError, match='faces.hypothesis'):",
      "        spec_obj.loader.exec_module(mod_obj)",
      "finally:",
      "    sys.meta_path.remove(blocker)",
      "    sys.modules.update(saved)",
      "print('STRICT_PARITY_OK')",
    ].join("\n");
    expect((await runPython(ownerDir, script)).trim()).toBe("STRICT_PARITY_OK");
  });

  it.concurrent("enforces strict pyright/mypy configs, preserves ruff format on skipLint, applies Ruff baseline select, and probes only active fingerprint tools", async () => {
    const ownerDir = makeTempDir("vs-py-strict-cfg-");
    fs.mkdirSync(path.join(ownerDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(ownerDir, "gen"), { recursive: true });
    fs.writeFileSync(path.join(ownerDir, "src", "app.py"), "def ok() -> int:\n    return 1\n", "utf8");
    fs.writeFileSync(path.join(ownerDir, "gen", "stub.py"), "X: int = 1\n", "utf8");
    fs.writeFileSync(
      path.join(ownerDir, "pyproject.toml"),
      '[project]\nname = "strict-demo"\nversion = "0.1.0"\nrequires-python = ">=3.12"\ndependencies = []\n',
      "utf8",
    );

    const venvBin = path.join(ownerDir, ".venv", "bin");
    fs.mkdirSync(venvBin, { recursive: true });
    const pyrightArgsLog = path.join(ownerDir, "pyright-args.txt");
    const ruffArgsLog = path.join(ownerDir, "ruff-args.txt");
    const mypyArgsLog = path.join(ownerDir, "mypy-args.txt");
    const tyProbeLog = path.join(ownerDir, "ty-probed.txt");
    const writeFakeBin = (name: string, body: string) => {
      fs.writeFileSync(path.join(venvBin, name), body, { mode: 0o755 });
    };
    writeFakeBin("pyright", `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pyright 1.1.400"; exit 0; fi\nprintf '%s' "$*" > "${pyrightArgsLog}"\nexit 0\n`);
    writeFakeBin("ruff", `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "ruff 0.11.0"; exit 0; fi\nprintf '%s\\n' "$*" >> "${ruffArgsLog}"\nexit 0\n`);
    writeFakeBin("mypy", `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "mypy 1.15.0"; exit 0; fi\nprintf '%s' "$*" > "${mypyArgsLog}"\nexit 0\n`);
    writeFakeBin("ty", `#!/bin/sh\necho "PROBED" >> "${tyProbeLog}"\necho "ty 1.0.0"\nexit 0\n`);

    const owner = defaultPythonOwner();

    // 1. Without pyrightconfig.json, strict temp config (-p) is passed, Ruff gets --extend-select, and inactive `ty` is NOT probed
    const tcNoCfg = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
    expect(tcNoCfg?.ok, tcNoCfg?.detail).toBe(true);
    const pyArgs = fs.readFileSync(pyrightArgsLog, "utf8");
    expect(pyArgs).toMatch(/^-p .+pyright-strict-[a-f0-9]+\.json$/);
    const generatedCfg = JSON.parse(fs.readFileSync(pyArgs.slice(3), "utf8")) as { typeCheckingMode: string; include: string[] };
    expect(generatedCfg.typeCheckingMode).toBe("strict");
    expect(generatedCfg.include.some((p) => p.endsWith(`${path.sep}gen`))).toBe(true);
    const ruffCalls = fs.readFileSync(ruffArgsLog, "utf8");
    expect(ruffCalls).toContain("--extend-select E,F,B,S,UP,SIM,BLE,ARG,RUF");
    expect(ruffCalls).toContain("format --check src");
    expect(fs.existsSync(tyProbeLog)).toBe(false);

    // 2. skipLint must NOT drop ruff format --check
    fs.writeFileSync(ruffArgsLog, "", "utf8");
    const skipLintOwner = { ...owner, stages: { ...owner.stages, lint: "skip" } } as ResolvedOwnerConfig;
    const tcSkipLint = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner: skipLintOwner, memory: makeMemory(ownerDir) });
    expect(tcSkipLint?.ok, tcSkipLint?.detail).toBe(true);
    expect(tcSkipLint?.summary).toContain("ruff-format");
    expect(tcSkipLint?.summary).not.toMatch(/\bruff\b(?!-format)/);
    expect(fs.readFileSync(ruffArgsLog, "utf8")).toContain("format --check src");

    // 3. pyrightconfig.json ignoring gen/ or using basic mode fails
    fs.writeFileSync(path.join(ownerDir, "pyrightconfig.json"), JSON.stringify({ include: ["src"], ignore: ["gen"], typeCheckingMode: "strict" }), "utf8");
    const tcIgnoreGen = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
    expect(tcIgnoreGen?.ok).toBe(false);
    expect(tcIgnoreGen?.detail).toContain("gen/");

    const strict = { typeCheckingMode: "strict" };
    for (const selection of [{ include: ["src"] }, { exclude: ["**/gen/*.py"] }, { ignore: ["**/gen/**"] }]) {
      fs.writeFileSync(path.join(ownerDir, "pyrightconfig.json"), JSON.stringify({ ...strict, ...selection }));
      const missed = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
      expect(missed?.ok).toBe(false);
      expect(missed?.detail).toContain("gen/");
    }
    fs.writeFileSync(path.join(ownerDir, "pyrightconfig.json"), JSON.stringify({ ...strict, include: ["src", "gen/**/*.py"] }));
    const globIncluded = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
    expect(globIncluded?.ok, globIncluded?.detail).toBe(true);

    fs.writeFileSync(path.join(ownerDir, "pyrightconfig.json"), JSON.stringify({ include: ["src", "gen"], typeCheckingMode: "basic" }), "utf8");
    const tcBasic = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
    expect(tcBasic?.ok).toBe(false);
    expect(tcBasic?.detail).toContain("strict");

    for (const coverage of [{ include: ["src"] }, { include: ["src", "gen"], exclude: ["**/stub.py"] }]) {
      fs.writeFileSync(path.join(ownerDir, "pyrightconfig.json"), JSON.stringify({ ...coverage, typeCheckingMode: "strict" }));
      const omitted = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
      expect(omitted?.ok).toBe(false);
      expect(omitted?.detail).toContain("gen/stub.py");
    }
    fs.writeFileSync(path.join(ownerDir, "pyrightconfig.json"), JSON.stringify({ ...strict, include: ["gen"] }));
    const omittedSource = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
    expect(omittedSource?.ok).toBe(false);
    expect(omittedSource?.detail).toContain("src/app.py");

    fs.rmSync(path.join(ownerDir, "pyrightconfig.json"), { force: true });
    fs.appendFileSync(path.join(ownerDir, "pyproject.toml"), "\n[tool.pyright]\ntypeCheckingMode = 'strict'\ninclude = ['src']\n");
    const tomlOmitted = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
    expect(tomlOmitted?.ok).toBe(false);
    expect(tomlOmitted?.detail).toContain("gen/");

    const project = path.join(ownerDir, "pyproject.toml");
    fs.writeFileSync(project, `[tool.pyright]\ntypeCheckingMode = "strict"\n"include" = ["gen"]\n`);
    const quoted = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
    expect(quoted?.ok).toBe(false);
    expect(quoted?.detail).toContain("src/app.py");
    const pyright = [
      "[tool.basedpyright]",
      "typeCheckingMode = 'basic'",
      "[tool.pyright] # checked",
      "typeCheckingMode = 'strict'",
      "exclude = ['gen/__pycache__'] # 'gen'",
      "include = [",
      "  'src',",
      "  # 'gen',",
      "]",
    ].join("\n");
    fs.writeFileSync(project, pyright);
    const commented = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
    expect(commented?.ok).toBe(false);
    expect(commented?.detail).toContain("gen/stub.py");
    const interpreter = path.join(venvBin, "python");
    fs.symlinkSync(onPath("python3")!, interpreter);
    fs.writeFileSync(project, pyright.replace("# 'gen',", "'gen',"));
    const included = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
    expect(included?.ok, included?.detail).toBe(true);
    expect(fs.readFileSync(pyrightArgsLog, "utf8")).toBe(`--pythonpath ${interpreter}`);
    fs.appendFileSync(project, "\nvenvPath = '.'\nvenv = 'custom'\n");
    const selected = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner, memory: makeMemory(ownerDir) });
    expect(selected?.ok, selected?.detail).toBe(true);
    expect(fs.readFileSync(pyrightArgsLog, "utf8")).toBe("");
    writeFakeBin("basedpyright", "#!/bin/sh\nexit 0\n");
    const based = makeTestOwnerConfig("python", "basedpyright", "pytest", { dir: "" });
    const wrongMode = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner: based, memory: makeMemory(ownerDir) });
    expect(wrongMode?.ok).toBe(false);
    expect(wrongMode?.detail).toContain("strict");

    // 4. mypy runs with --strict and includes gen
    const mypyOwner: ResolvedOwnerConfig = {
      ...owner,
      stages: { ...owner.stages, types: "mypy" as ResolvedOwnerConfig["stages"]["types"] },
    };
    const tcMypy = await pythonTarget.typecheck({ root: ownerDir, ownerDir, dirPrefix: "", owner: mypyOwner, memory: makeMemory(ownerDir) });
    expect(tcMypy?.ok, tcMypy?.detail).toBe(true);
    const mypyArgs = fs.readFileSync(mypyArgsLog, "utf8");
    expect(mypyArgs).toContain("--strict");
    expect(mypyArgs).toContain("gen");
  });

  it.concurrent("spreads the same field twice in Python records and matched variants", async () => {
    const md = [
      "# Twice",
      "",
      "## Rules",
      "",
      "### Twice state",
      "",
      "```quint",
      "type Action = Deposit({ note: str }) | Reset",
      "type State = { balance: int, last: Action }",
      'pure val initial: State = { balance: 0, last: Deposit({ note: "seed" }) }',
      "pure def alwaysNonNeg(s: State): bool = s.balance >= 0",
      "pure def canBump(s: State): bool = true",
      "pure def bump(s: State): State = { ...s, balance: s.balance + 1 }",
      "pure def twice(s: State): State = { ...{ ...s, balance: 1 }, balance: 2 }",
      "pure def rename(a: Action): Action = match a {",
      '  | Deposit(d) => Deposit({ ...{ ...d, note: "inner" }, note: "outer" })',
      "  | Reset => Reset",
      "}",
      "```",
      "",
    ].join("\n");
    const spec = parseSpec("", "spec/twice.md", md);
    const specs = [spec];
    const models = await compileSpecs(specs);
    const ownerDir = makeTempDir("vs-py-twice-");
    const owner = defaultPythonOwner();
    writeEmittedFiles(ownerDir, {
      root: ownerDir, ownerDir, namespace: "twice-py", owner, specs, models, needed: ["twice"],
    });
    const script = [
      "from gen import twice",
      "assert twice.twice(twice.initial).balance == 2",
      "assert twice.rename(twice.initial.last).note == 'outer'",
      "print('ALL_OK')",
    ].join("\n");
    expect((await runPython(ownerDir, script)).trim()).toBe("ALL_OK");
  });
});
