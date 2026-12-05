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

const temps = helpers.createTempTracker();
const makeTempDir = temps.makeTempDir;
const canonicalJson = helpers.canonicalWireJson;
const {
  compileSpecsWithQuint,
  emitAndPrepareRustRoot,
  emitAndRunPythonScript,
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
    let rs_state_json = serde_json::to_string(&rs_state).expect("Rust serialize state failed");

    let ev_val = &input["eventWithExtra"];
    let rs_event = wire::parse_event(ev_val).expect("Rust parse_event failed on event with extra field");
    let rs_event_json = serde_json::to_string(&rs_event).expect("Rust serialize event failed");
    let rs_next = wire::step(&rs_state, &rs_event);
    let rs_next_json = serde_json::to_string(&rs_next).expect("Rust serialize next state failed");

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
});
