import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as quintHelpers from "@informalsystems/quint/dist/src/cliHelpers.js";
import { toItf } from "@informalsystems/quint/dist/src/itf.js";
import { newRng } from "@informalsystems/quint/dist/src/rng.js";
import { Evaluator } from "@informalsystems/quint/dist/src/runtime/impl/evaluator.js";
import { newTraceRecorder } from "@informalsystems/quint/dist/src/runtime/trace.js";
import type { Model } from "../../gen.ts";
import { rustCrateName } from "../../gen/rust.ts";
import type { Json } from "../../gen/types.ts";
import { readSpecs, type Spec } from "../../parse.ts";
import * as helpers from "./_helpers.ts";
import { emitAndPrepareRustRoot, emitAndRunPythonScript } from "./_wire.ts";

const temps = helpers.createTempTracker();
const makeTempDir = temps.makeTempDir;
const canonicalJson = helpers.canonicalWireJson;
const {
  compileSpecsWithQuint,
  loadGeneratedTsModule,
  runCargoTestWithFallback,
} = helpers;
let cachedTargetDir: string | undefined;

function cargoTargetDir(): string {
  if (!cachedTargetDir) {
    cachedTargetDir = process.env.CARGO_TARGET_DIR || path.join(os.tmpdir(), "vibestack-rust-test-target");
    fs.mkdirSync(cachedTargetDir, { recursive: true });
  }
  return cachedTargetDir;
}

afterAll(() => temps.cleanup());

function wireStringify(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

const WIRE_SPEC_MD = `# Cross-Target Wire Protocol

## Types

### Wire types across all primitives, collections, maps, records, and sums

\`\`\`quint
import num.* from "./num"

type Priority = Low | Medium | High

type Attachment =
  | Empty
  | Token({ wei: U256, label: str })
  | Bundle({ ids: List[int], tags: Set[str] })

type Meta = {
  owner: str,
  rev: SafeInt,
}

type State = {
  safeCount: SafeInt,
  i64Val: I64,
  u64Val: U64,
  i128Val: I128,
  u128Val: U128,
  i256Val: I256,
  u256Val: U256,
  tags: Set[str],
  nums: Set[int],
  history: List[int],
  attachments: List[Attachment],
  scores: str -> int,
  balances: str -> U256,
  priority: Priority,
  meta: Meta,
}
\`\`\`

## State Machine

### Initial state and update transition

\`\`\`quint
pure val initial: State = {
  safeCount: 9007199254740991,
  i64Val: MIN_I64,
  u64Val: MAX_U64,
  i128Val: MIN_I128,
  u128Val: MAX_U128,
  i256Val: MIN_I256,
  u256Val: MAX_U256,
  tags: Set("alpha", "beta"),
  nums: Set(-10, 0, 42),
  history: List(-5, 0, 7),
  attachments: List(
    Empty,
    Token({ wei: 1000000000000000000, label: "eth" }),
    Bundle({ ids: List(1, 2, 3), tags: Set("x", "y") }),
  ),
  scores: Map()
    .put("", 1)
    .put("__proto__", 2)
    .put("constructor", 3)
    .put("toString", 4)
    .put("$prefixed", 5)
    .put("0", 6)
    .put("-1", 7),
  balances: Map()
    .put("__proto__", MAX_U256)
    .put("constructor", 1000000000000000000)
    .put("$prefixed", 0),
  priority: Medium,
  meta: { owner: "alice", rev: 1 },
}

pure val attachmentValues: Set[Attachment] = Set(
  Empty,
  Token({ wei: 1, label: "a" }),
  Bundle({ ids: List(1), tags: Set("t") }),
)

pure def alwaysValid(s: State): bool =
  isSafeInt(s.safeCount) and isU256(s.u256Val) and isSafeInt(s.meta.rev)

pure def canUpdate(
  s: State,
  delta: SafeInt,
  amount: U256,
  key: str,
  tag: str,
  priority: Priority,
  attachment: Attachment,
): bool =
  isSafeInt(s.safeCount - delta) and isU256(amount) and key != "forbidden" and tag != ""

pure def update(
  s: State,
  delta: SafeInt,
  amount: U256,
  key: str,
  tag: str,
  priority: Priority,
  attachment: Attachment,
): State = {
  ...s,
  safeCount: s.safeCount - delta,
  u256Val: amount,
  tags: s.tags.union(Set(tag)),
  history: s.history.append(delta),
  attachments: s.attachments.append(attachment),
  scores: s.scores.put(key, delta),
  balances: s.balances.put(key, amount),
  priority: priority,
  meta: { ...s.meta, rev: s.meta.rev + 1 },
}
\`\`\`
`;

interface CompiledWire {
  readonly specs: Spec[];
  readonly models: Map<string, Model>;
  readonly itfInitialWireJson: string;
}

interface TsWireModule {
  parseState: (x: unknown) => unknown;
  encodeState: (s: unknown) => string;
  parseEvent: (x: unknown) => unknown;
  toWireJson: (v: unknown) => string;
  step: (s: unknown, e: unknown) => unknown;
}

async function compileWireSpec(): Promise<CompiledWire> {
  const root = makeTempDir("vs-wire-qnt-");
  const specs = readSpecs(root, { "spec/wire.md": WIRE_SPEC_MD });
  const { models, mainTyped } = await compileSpecsWithQuint(specs, root, { mainModule: "wire", passMain: true });

  const rng = newRng(1n);
  const evaluator = new Evaluator(mainTyped.resolver.table, newTraceRecorder(0, rng, 1), rng);
  const asked = quintHelpers.toExpr(mainTyped, "{ initial: initial }").unwrap();
  const evaluated = evaluator.evaluate(asked);
  if (evaluated.isLeft()) {
    throw new Error(`Quint evaluation failed: ${String(evaluated.value.message ?? evaluated.value.code)}`);
  }
  const itfRes = toItf(["initial"], [evaluated.value]);
  if (itfRes.isLeft()) throw new Error(`Quint toItf failed: ${String(itfRes.value)}`);
  const itfState = (itfRes.value as { states: Record<string, unknown>[] }).states[0].initial;
  const wireModel = models.get("wire")!;
  const stateVal = wireModel.ir.vals.find((v) => v.name === "initial")!;
  const stateType: Json = stateVal.typeAnnotation ?? wireModel.ir.typeOf(stateVal.id);
  const decoded = wireModel.decode(stateType, itfState);
  const canon = wireModel.holdsSet(stateType) ? wireModel.canon(stateType, decoded) : decoded;
  return { specs, models, itfInitialWireJson: wireStringify(canon) };
}

async function loadTsWireModule(models: Map<string, Model>): Promise<TsWireModule> {
  return await loadGeneratedTsModule(makeTempDir("vs-wire-ts-"), models, "wire") as unknown as TsWireModule;
}

function runRustHarness(
  specs: Spec[],
  models: Map<string, Model>,
  namespace: string,
  payload: Record<string, unknown>,
  rustTestCode: string,
): Record<string, unknown> {
  const root = makeTempDir("vs-wire-rust-");
  const genDir = emitAndPrepareRustRoot(root, specs, models, ["num", "wire"], namespace);
  const inFile = path.join(root, "in.json");
  const outFile = path.join(root, "out.json");
  fs.writeFileSync(inFile, JSON.stringify(payload), "utf8");

  const crate = rustCrateName(namespace);
  const fullRust = [
    `use ${crate}::wire;`,
    "",
    "#[test]",
    "fn run_wire_check() {",
    `    let raw_in = std::fs::read_to_string(${JSON.stringify(inFile)}).expect("read in");`,
    `    let input: serde_json::Value = serde_json::from_str(&raw_in).expect("parse in");`,
    rustTestCode,
    `    let json = serde_json::to_string(&output).expect("serialize out");`,
    `    std::fs::write(${JSON.stringify(outFile)}, json).expect("write out");`,
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(genDir, "tests", "wire_check.rs"), fullRust, "utf8");
  runCargoTestWithFallback(root, path.join(genDir, "Cargo.toml"), "wire_check", cargoTargetDir(), "Rust wire test failed");
  return JSON.parse(fs.readFileSync(outFile, "utf8")) as Record<string, unknown>;
}

function runPythonHarness(
  specs: Spec[],
  models: Map<string, Model>,
  namespace: string,
  payload: Record<string, unknown>,
  script: string,
): Record<string, unknown> {
  const root = makeTempDir("vs-wire-py-");
  const inFile = path.join(root, "in.json");
  fs.writeFileSync(inFile, JSON.stringify(payload), "utf8");
  const stdout = emitAndRunPythonScript(root, specs, models, ["num", "wire"], namespace, script, [inFile], "Python wire test failed");
  return JSON.parse(stdout) as Record<string, unknown>;
}

describe("Cross-language JSON wire roundtrip and negative rejection matrix", () => {
  it("completes Quint ITF -> TS -> Rust -> Python -> TS roundtrip and negative rejection matrix across all 3 targets", async () => {
    const { specs, models, itfInitialWireJson } = await compileWireSpec();
    const tsMod = await loadTsWireModule(models);

    const tsState1 = tsMod.parseState(JSON.parse(itfInitialWireJson)) as Record<string, unknown> | undefined;
    expect(tsState1).toBeDefined();
    expect(Object.getPrototypeOf(tsState1!.scores)).toBeNull();
    expect(Object.getPrototypeOf(tsState1!.balances)).toBeNull();
    expect(tsState1!.u256Val).toBe((1n << 256n) - 1n);
    expect(tsState1!.i64Val).toBe(-(1n << 63n));
    expect((tsState1!.scores as Record<string, number>)["__proto__"]).toBe(2);
    expect((tsState1!.scores as Record<string, number>)["$prefixed"]).toBe(5);

    const jsonFromTs = tsMod.encodeState(tsState1);
    expect(jsonFromTs).not.toContain("$__proto__");
    expect(jsonFromTs).toContain('"$prefixed":5');

    const rawEventWithExtra = {
      type: "update",
      delta: 100,
      amount: "1234567890123456789012345678901234567890",
      key: "__proto__",
      tag: "gamma",
      priority: "High",
      attachment: { tag: "Token", wei: "42000000000000000000", label: "tip" },
      unknownExtraField: { shouldBeIgnored: true },
    };
    const tsEvent1 = tsMod.parseEvent(rawEventWithExtra) as Record<string, unknown> | undefined;
    expect(tsEvent1).toBeDefined();
    expect("unknownExtraField" in tsEvent1!).toBe(false);
    const eventJsonFromTs = tsMod.toWireJson(tsEvent1);
    const tsNextState = tsMod.step(tsState1, tsEvent1);
    const tsNextJson = tsMod.encodeState(tsNextState);

    const baseStateObj = JSON.parse(jsonFromTs) as Record<string, unknown>;
    const baseEventObj = JSON.parse(eventJsonFromTs) as Record<string, unknown>;
    const maxU256Plus1 = (1n << 256n).toString();
    const minI64Minus1 = (-(1n << 63n) - 1n).toString();
    const maxI64Plus1 = (1n << 63n).toString();

    const negativeStateCases: Record<string, Record<string, unknown>> = {
      safeIntAboveMax: { ...baseStateObj, safeCount: 9007199254740992 },
      safeIntBelowMin: { ...baseStateObj, safeCount: -9007199254740992 },
      boolTrueForInt: { ...baseStateObj, safeCount: true },
      boolFalseForInt: { ...baseStateObj, safeCount: false },
      floatForInt: { ...baseStateObj, safeCount: 1.5 },
      numberForU256: { ...baseStateObj, u256Val: 123 },
      boolForU256: { ...baseStateObj, u256Val: true },
      negativeForU256: { ...baseStateObj, u256Val: "-1" },
      leadingZeroForU256: { ...baseStateObj, u256Val: "01" },
      negZeroForU256: { ...baseStateObj, u256Val: "-0" },
      plusSignForU256: { ...baseStateObj, u256Val: "+1" },
      hexForU256: { ...baseStateObj, u256Val: "0x10" },
      overflowU256: { ...baseStateObj, u256Val: maxU256Plus1 },
      numberForI64: { ...baseStateObj, i64Val: 42 },
      underflowI64: { ...baseStateObj, i64Val: minI64Minus1 },
      overflowI64: { ...baseStateObj, i64Val: maxI64Plus1 },
      unknownTopFieldInState: { ...baseStateObj, rogueField: 1 },
      unknownNestedRecordField: { ...baseStateObj, meta: { owner: "alice", rev: 1, extra: "bad" } },
      unknownTaggedUnionField: {
        ...baseStateObj,
        attachments: [{ tag: "Token", wei: "1", label: "a", extra: 9 }],
      },
      duplicateStringSetElement: { ...baseStateObj, tags: ["dup", "dup"] },
      duplicateIntSetElement: { ...baseStateObj, nums: [7, 7] },
    };

    const negativeEventCases: Record<string, Record<string, unknown>> = {
      safeIntAboveMaxEvent: { ...baseEventObj, delta: 9007199254740992 },
      boolTrueForIntEvent: { ...baseEventObj, delta: true },
      numberForU256Event: { ...baseEventObj, amount: 123 },
      overflowU256Event: { ...baseEventObj, amount: maxU256Plus1 },
    };

    for (const [name, bad] of Object.entries(negativeStateCases)) {
      expect(tsMod.parseState(bad), `TS should reject state case: ${name}`).toBeUndefined();
    }
    for (const [name, bad] of Object.entries(negativeEventCases)) {
      expect(tsMod.parseEvent(bad), `TS should reject event case: ${name}`).toBeUndefined();
    }

    const rustResult = runRustHarness(
      specs,
      models,
      "wire-rt",
      {
        stateJson: jsonFromTs,
        eventWithExtra: rawEventWithExtra,
        negativeStateCases,
        negativeEventCases,
      },
      `
    let state_json = input["stateJson"].as_str().expect("stateJson str");
    let rs_state = wire::parse_state_str(state_json).expect("Rust parse_state_str failed");
    let rs_state_json = wire::encode_state_str(&rs_state).expect("Rust encode_state_str failed");
    let rs_state_val = wire::encode_state_value(&rs_state).expect("Rust encode_state_value failed");
    assert_eq!(serde_json::from_str::<serde_json::Value>(&rs_state_json).expect("parse val"), rs_state_val);

    let ev_val = &input["eventWithExtra"];
    let rs_event = wire::parse_event(ev_val).expect("Rust parse_event failed on event with extra field");
    let rs_event_json = wire::encode_event_str(&rs_event).expect("Rust encode_event_str failed");
    let rs_event_val = wire::encode_event_value(&rs_event).expect("Rust encode_event_value failed");
    assert_eq!(serde_json::from_str::<serde_json::Value>(&rs_event_json).expect("parse ev val"), rs_event_val);
    assert_eq!(rs_event.event_type(), "update");
    let rs_next = wire::step(&rs_state, &rs_event);
    let rs_next_json = wire::encode_state_str(&rs_next).expect("Rust encode_state_str next failed");

    let mut neg_states = serde_json::Map::new();
    for (k, v) in input["negativeStateCases"].as_object().expect("neg states obj") {
        let s = serde_json::to_string(v).expect("ser neg state");
        neg_states.insert(k.clone(), serde_json::Value::Bool(wire::parse_state_str(&s).is_none()));
    }
    let mut neg_events = serde_json::Map::new();
    for (k, v) in input["negativeEventCases"].as_object().expect("neg events obj") {
        let s = serde_json::to_string(v).expect("ser neg event");
        neg_events.insert(k.clone(), serde_json::Value::Bool(wire::parse_event_str(&s).is_none()));
    }
    let output = serde_json::json!({
        "stateJson": rs_state_json,
        "eventJson": rs_event_json,
        "nextStateJson": rs_next_json,
        "negStates": neg_states,
        "negEvents": neg_events,
    });`,
    );

    const jsonFromRust = rustResult.stateJson as string;
    const eventJsonFromRust = rustResult.eventJson as string;
    const rustNextJson = rustResult.nextStateJson as string;
    expect(eventJsonFromRust).not.toContain("unknownExtraField");

    for (const [name, rejected] of Object.entries(rustResult.negStates as Record<string, boolean>)) {
      expect(rejected, `Rust should reject state case: ${name}`).toBe(true);
    }
    for (const [name, rejected] of Object.entries(rustResult.negEvents as Record<string, boolean>)) {
      expect(rejected, `Rust should reject event case: ${name}`).toBe(true);
    }

    const pyResult = runPythonHarness(
      specs,
      models,
      "wire-rt",
      {
        stateJsonFromRust: jsonFromRust,
        eventWithExtra: rawEventWithExtra,
        negativeStateCases,
        negativeEventCases,
      },
      [
        "import json, sys",
        "from gen import wire",
        "with open(sys.argv[1], 'r', encoding='utf-8') as f:",
        "    data = json.load(f)",
        "raw_state = json.loads(data['stateJsonFromRust'])",
        "py_state = wire.parse_state(raw_state)",
        "assert py_state is not None, 'Python parse_state failed'",
        "if wire.STATE_ADAPTER is not None:",
        "    pyd_state = wire.STATE_ADAPTER.validate_python(raw_state)",
        "    assert pyd_state == py_state",
        "py_state_json = json.dumps(wire.encode_state(py_state))",
        "py_event = wire.parse_event(data['eventWithExtra'])",
        "assert py_event is not None, 'Python parse_event failed on event with extra field'",
        "py_event_encoded = wire.encode_event(py_event)",
        "assert 'unknownExtraField' not in py_event_encoded",
        "py_event_json = json.dumps(py_event_encoded)",
        "py_next = wire.step(py_state, py_event)",
        "py_next_json = json.dumps(wire.encode_state(py_next))",
        "neg_states = {k: (wire.parse_state(v) is None) for k, v in data['negativeStateCases'].items()}",
        "neg_events = {k: (wire.parse_event(v) is None) for k, v in data['negativeEventCases'].items()}",
        "print(json.dumps({",
        "    'stateJson': py_state_json,",
        "    'eventJson': py_event_json,",
        "    'nextStateJson': py_next_json,",
        "    'negStates': neg_states,",
        "    'negEvents': neg_events,",
        "}))",
      ].join("\n"),
    );

    const jsonFromPython = pyResult.stateJson as string;
    const eventJsonFromPython = pyResult.eventJson as string;
    const pyNextJson = pyResult.nextStateJson as string;

    for (const [name, rejected] of Object.entries(pyResult.negStates as Record<string, boolean>)) {
      expect(rejected, `Python should reject state case: ${name}`).toBe(true);
    }
    for (const [name, rejected] of Object.entries(pyResult.negEvents as Record<string, boolean>)) {
      expect(rejected, `Python should reject event case: ${name}`).toBe(true);
    }

    const tsStateFinal = tsMod.parseState(JSON.parse(jsonFromPython)) as Record<string, unknown> | undefined;
    expect(tsStateFinal).toBeDefined();
    expect(Object.getPrototypeOf(tsStateFinal!.scores)).toBeNull();
    expect(Object.getPrototypeOf(tsStateFinal!.balances)).toBeNull();
    expect(tsStateFinal!.u256Val).toBe((1n << 256n) - 1n);
    const jsonFinal = tsMod.encodeState(tsStateFinal);

    const cItf = canonicalJson(JSON.parse(itfInitialWireJson));
    const cTs = canonicalJson(JSON.parse(jsonFromTs));
    const cRust = canonicalJson(JSON.parse(jsonFromRust));
    const cPy = canonicalJson(JSON.parse(jsonFromPython));
    const cFinal = canonicalJson(JSON.parse(jsonFinal));

    expect(cTs).toBe(cItf);
    expect(cRust).toBe(cItf);
    expect(cPy).toBe(cItf);
    expect(cFinal).toBe(cItf);

    const cEvTs = canonicalJson(JSON.parse(eventJsonFromTs));
    const cEvRust = canonicalJson(JSON.parse(eventJsonFromRust));
    const cEvPy = canonicalJson(JSON.parse(eventJsonFromPython));
    expect(cEvRust).toBe(cEvTs);
    expect(cEvPy).toBe(cEvTs);

    const cNextTs = canonicalJson(JSON.parse(tsNextJson));
    const cNextRust = canonicalJson(JSON.parse(rustNextJson));
    const cNextPy = canonicalJson(JSON.parse(pyNextJson));
    expect(cNextRust).toBe(cNextTs);
    expect(cNextPy).toBe(cNextTs);
  }, 120_000);

  it("roundtrips non-record top-level State types (List[U64], Set[int], str -> U256) with encode_state and JsonFileStore", async () => {
    const NON_RECORD_SPECS: Record<string, string> = {
      "spec/u64list.md": `# U64 List State

## Rules

### Top-level List[U64] state

\`\`\`quint
import num.* from "./num"

pure val initial: List[U64] = List(0, MAX_U64)
pure def alwaysValid(s: List[U64]): bool = s.length() >= 1
pure def canPush(s: List[U64], v: U64): bool = isU64(v) and s.length() < 10
pure def push(s: List[U64], v: U64): List[U64] = s.append(v)
\`\`\`
`,
      "spec/setstate.md": `# Set State

## Rules

### Top-level Set state

\`\`\`quint
pure val initial: Set[int] = Set(-1, 0, 42)
pure def alwaysNonEmpty(s: Set[int]): bool = s.size() >= 0
pure def canAdd(s: Set[int], x: int): bool = x >= -100 and x <= 100
pure def add(s: Set[int], x: int): Set[int] = s.union(Set(x))
\`\`\`
`,
      "spec/mapstate.md": `# Map State

## Rules

### Top-level Map state

\`\`\`quint
import num.* from "./num"

pure val initial: str -> U256 = Map().put("eth", MAX_U256).put("zero", 0)
pure def alwaysValid(s: str -> U256): bool = true
pure def canCredit(s: str -> U256, k: str, v: U256): bool = k != "" and isU256(v)
pure def credit(s: str -> U256, k: str, v: U256): str -> U256 = s.put(k, v)
\`\`\`
`,
    };

    const root = makeTempDir("vs-wire-nonrec-");
    const specs = readSpecs(root, NON_RECORD_SPECS);
    const { models } = await compileSpecsWithQuint(specs, root, {});
    const tsSet = await loadGeneratedTsModule(makeTempDir("vs-wire-ts-set-"), models, "setstate") as unknown as TsWireModule;
    const tsSetParsed = tsSet.parseState([-1, 0, 42]);
    expect(tsSetParsed).toBeDefined();
    const tsSetInit = typeof tsSet.encodeState === "function" ? tsSet.encodeState(tsSetParsed) : wireStringify(tsSetParsed);

    const rustRoot = makeTempDir("vs-wire-rs-nonrec-");
    const namespace = "nonrec-wire";
    const crateName = rustCrateName(namespace);
    const genDir = emitAndPrepareRustRoot(rustRoot, specs, models, ["num", "u64list", "setstate", "mapstate"], namespace);
    const manifest = path.join(genDir, "Cargo.toml");
    const testSrc = `
use ${crateName}::_machine::JsonFileStore;
use ${crateName}::{mapstate, setstate, u64list, u64list_machine};

#[test]
fn non_record_states_roundtrip() -> Result<(), String> {
    let u0 = u64list::initial();
    let u0_str = u64list::encode_state_str(&u0).map_err(|e| e.to_string())?;
    assert_eq!(u0_str, r#"["0","18446744073709551615"]"#);
    assert_eq!(u64list::parse_state_str(&u0_str), Some(u0.clone()));
    assert_eq!(u64list::encode_state_value(&u0).map_err(|e| e.to_string())?, serde_json::json!(["0", "18446744073709551615"]));
    assert!(u64list::parse_state(&serde_json::json!([0, 123])).is_none());

    let store_dir = std::env::temp_dir().join(format!("vs-u64-store-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&store_dir);
    let store = JsonFileStore::new(&store_dir);
    let m1 = u64list_machine::Machine::with_store(store.clone(), "acct/1");
    let next = m1.send_push(42).map_err(|e| e.to_string())?;
    assert_eq!(next, vec![0_u64, u64::MAX, 42_u64]);
    let m2 = u64list_machine::Machine::open(store, "acct/1").map_err(|e| e.to_string())?;
    assert_eq!(m2.get().map_err(|e| e.to_string())?, vec![0_u64, u64::MAX, 42_u64]);
    let _ = std::fs::remove_dir_all(&store_dir);

    let s0 = setstate::initial();
    let s0_str = setstate::encode_state_str(&s0).map_err(|e| e.to_string())?;
    assert_eq!(setstate::parse_state_str(&s0_str), Some(s0));
    assert!(setstate::parse_state_str("[1,1]").is_none());
    assert!(setstate::parse_state_str("[9007199254740992]").is_none());

    let mp0 = mapstate::initial();
    let mp0_str = mapstate::encode_state_str(&mp0).map_err(|e| e.to_string())?;
    let mp0_val = mapstate::encode_state_value(&mp0).map_err(|e| e.to_string())?;
    assert_eq!(mp0_val["eth"], serde_json::json!("115792089237316195423570985008687907853269984665640564039457584007913129639935"));
    assert_eq!(mapstate::parse_state_str(&mp0_str), Some(mp0));
    Ok(())
}
`;
    fs.writeFileSync(path.join(genDir, "tests", "nonrec_roundtrip.rs"), testSrc, "utf8");
    runCargoTestWithFallback(rustRoot, manifest, "nonrec_roundtrip", cargoTargetDir(), "Rust non-record roundtrip failed");
    runCargoTestWithFallback(rustRoot, manifest, "properties", cargoTargetDir(), "Rust non-record properties failed");
    expect(canonicalJson(JSON.parse(tsSetInit))).toBe(canonicalJson([-1, 0, 42]));
  }, 150_000);
});
