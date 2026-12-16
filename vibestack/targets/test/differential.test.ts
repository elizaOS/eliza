import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as quintHelpers from "@informalsystems/quint/dist/src/cliHelpers.js";
import { toItf } from "@informalsystems/quint/dist/src/itf.js";
import { newRng } from "@informalsystems/quint/dist/src/rng.js";
import { Evaluator } from "@informalsystems/quint/dist/src/runtime/impl/evaluator.js";
import { newTraceRecorder } from "@informalsystems/quint/dist/src/runtime/trace.js";
import { afterAll, describe, expect, it } from "vitest";
import type { Model } from "../../gen.ts";
import { emitPythonOwner } from "../../gen/python.ts";
import { rustCrateName } from "../../gen/rust.ts";
import type { Json } from "../../gen/types.ts";
import { readSpecs, type Spec } from "../../parse.ts";
import { exec } from "../../run.ts";
import { allTargets, ensureTargetsLoaded, getTarget, requireTarget } from "../index.ts";
import { pythonTarget } from "../python.ts";
import { rustTarget } from "../rust.ts";
import { tsTarget, vibelangTarget } from "../ts.ts";
import {
  canonicalWireJson,
  compileSpecsWithQuint,
  createTempTracker,
  loadGeneratedTsModule,
  makeTestOwnerConfig,
  writeEmittedFiles,
} from "./_helpers.ts";
import { emitAndPrepareRustRoot } from "./_wire.ts";

const temps = createTempTracker();
const makeTempDir = temps.makeTempDir;
let sharedCargoTargetDir: string | undefined;

function cargoTargetDir(): string {
  if (!sharedCargoTargetDir) {
    sharedCargoTargetDir = process.env.CARGO_TARGET_DIR || path.join(os.tmpdir(), "vibestack-rust-test-target");
    fs.mkdirSync(sharedCargoTargetDir, { recursive: true });
  }
  return sharedCargoTargetDir;
}

afterAll(() => temps.cleanup());

const canonicalJson = canonicalWireJson;

interface CompiledBundle {
  readonly specs: Spec[];
  readonly models: Map<string, Model>;
  readonly quintEvaluated: Record<string, unknown>;
}

async function compileAndEvalQuint(
  specFiles: Record<string, string>,
  mainModule: string,
  evalVals: readonly string[],
): Promise<CompiledBundle> {
  const root = makeTempDir("vs-diff-qnt-");
  const specs = readSpecs(root, specFiles);
  const { models, mainTyped } = await compileSpecsWithQuint(specs, root, { mainModule, passMain: true });

  const rng = newRng(1n);
  const evaluator = new Evaluator(mainTyped.resolver.table, newTraceRecorder(0, rng, 1), rng);
  const recordExpr = `{ ${evalVals.map((n) => `${n}: ${n}`).join(", ")} }`;
  const asked = quintHelpers.toExpr(mainTyped, recordExpr).unwrap();
  const evaluated = evaluator.evaluate(asked);
  if (evaluated.isLeft()) {
    const details: string[] = [];
    for (const n of evalVals) {
      const single = evaluator.evaluate(quintHelpers.toExpr(mainTyped, n).unwrap());
      if (single.isLeft()) details.push(`${n}: ${String(single.value.message ?? single.value.code)}`);
    }
    throw new Error(`Quint evaluation failed:\n${details.join("\n")}`);
  }
  const itfRes = toItf([...evalVals], [evaluated.value]);
  if (itfRes.isLeft()) throw new Error(`Quint toItf failed: ${String(itfRes.value)}`);
  const itfState = (itfRes.value as { states: Record<string, unknown>[] }).states[0];
  const mainModel = models.get(mainModule)!;
  const valTypes = new Map<string, Json>();
  for (const v of mainModel.ir.vals) valTypes.set(v.name, v.typeAnnotation ?? mainModel.ir.typeOf(v.id));

  const quintEvaluated: Record<string, unknown> = {};
  for (const name of evalVals) {
    const vt = valTypes.get(name)!;
    const decoded = mainModel.decode(vt, itfState[name]);
    quintEvaluated[name] = mainModel.holdsSet(vt) ? mainModel.canon(vt, decoded) : decoded;
  }
  return { specs, models, quintEvaluated };
}

function runTsTarget(models: Map<string, Model>, mainModule: string): Promise<Record<string, unknown>> {
  return loadGeneratedTsModule(makeTempDir("vs-diff-ts-"), models, mainModule);
}

async function runRustEval(
  specs: Spec[],
  models: Map<string, Model>,
  needed: readonly string[],
  namespace: string,
  mainModule: string,
  rustBody: string,
): Promise<Record<string, unknown>> {
  const root = makeTempDir("vs-diff-rust-");
  const genDir = emitAndPrepareRustRoot(root, specs, models, needed, namespace);
  const crate = rustCrateName(namespace);
  const outFile = path.join(root, "rust-out.json");
  const harness = [
    `use ${crate}::${mainModule};`,
    "",
    "#[test]",
    "fn emit_eval_json() {",
    rustBody,
    `    let json = serde_json::to_string(&out).expect("serialize");`,
    `    std::fs::write(${JSON.stringify(outFile)}, json).expect("write");`,
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(genDir, "tests", "diff_eval.rs"), harness, "utf8");
  const env = { ...process.env, CARGO_TARGET_DIR: cargoTargetDir() };
  const args = ["test", "--manifest-path", path.join(genDir, "Cargo.toml"), "--test", "diff_eval", "--quiet"];
  let r = await exec("cargo", args, root, env);
  if (r.status !== 0 && /download|network|connect|query/i.test(`${r.stdout}\n${r.stderr}`)) {
    r = await exec("cargo", [args[0], "--offline", ...args.slice(1)], root, env);
  }
  if (r.status !== 0) throw new Error(`Rust differential test failed:\n${r.stdout}\n${r.stderr}`);
  return JSON.parse(fs.readFileSync(outFile, "utf8")) as Record<string, unknown>;
}

async function runPythonEval(
  specs: Spec[],
  models: Map<string, Model>,
  needed: readonly string[],
  namespace: string,
  pyScript: string,
): Promise<Record<string, unknown>> {
  const root = makeTempDir("vs-diff-py-");
  const owner = makeTestOwnerConfig("python", "pyright", "pytest");
  const { files } = emitPythonOwner({ specs, models, needed, namespace, owner, root, ownerDir: root });
  writeEmittedFiles(path.join(root, "gen"), files);
  const r = await exec("python3", ["-c", pyScript], root, { ...process.env, PYTHONPATH: root, PYTHONDONTWRITEBYTECODE: "1" });
  if (r.status !== 0) throw new Error(`Python differential eval failed (exit ${r.status}):\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

const CORNER_SPEC_MD = `# Differential Corner Cases

## Types

### All target types and bounded numerics

\`\`\`quint
import num.* from "./num"

type Color = Red | Green | Blue

type Shape = Circle({ r: int }) | Rect({ w: int, h: int }) | Point

type Pair = { a: int, b: int }

type DivModQuad = {
  negPosQ: int,
  negPosR: int,
  posNegQ: int,
  posNegR: int,
  negNegQ: int,
  negNegR: int,
  zeroNegQ: int,
  zeroNegR: int,
  posPosQ: int,
  posPosR: int,
  zeroMulNeg: int,
}

type NumBounds = {
  safeMin: SafeInt,
  safeMax: SafeInt,
  i64Min: I64,
  i64Max: I64,
  u64Max: U64,
  i128Min: I128,
  i128Max: I128,
  u128Max: U128,
  i256Min: I256,
  i256Max: I256,
  u256Max: U256,
  wei: U256,
  i64DivNegPos: I64,
  i64ModNegPos: I64,
  i128DivPosNeg: I128,
  i128ModPosNeg: I128,
  i256DivNegNeg: I256,
  i256ModNegNeg: I256,
  u256Div: U256,
  u256Mod: U256,
}

type State = {
  quads: DivModQuad,
  nums: NumBounds,
  advMap: str -> int,
  advMapLookups: List[int],
  advMapHas: List[bool],
  listOps: List[int],
  listMapped: List[int],
  listSelected: List[int],
  listFoldSum: int,
  listRemovedValid: List[int],
  listRemovedZero: List[int],
  listRemovedNeg: List[int],
  listRemovedOob: List[int],
  listNthHits: List[int],
  listPreds: List[bool],
  setUnion: Set[int],
  setIntersect: Set[int],
  setExclude: Set[int],
  setFiltered: Set[int],
  setPreds: List[bool],
  setEmpty: Set[str],
  recUpdated: Pair,
  plainSumEq: List[bool],
  plainColor: Color,
  taggedList: List[Shape],
  matchResults: List[int],
  logicOps: List[bool],
}
\`\`\`

## Helpers

### Corner-case functions

\`\`\`quint
pure def areaOf(s: Shape, extra: int): int = match s {
  | Circle(c) => c.r * c.r + extra
  | Rect(rc) => rc.w * rc.h + extra
  | Point => 0
}

pure def areaWithWildcard(s: Shape): int = match s {
  | Circle(x) => x.r
  | _ => -1
}

pure def buildAdvMap(base: str -> int): str -> int =
  base
    .put("", 10)
    .put("__proto__", 20)
    .put("constructor", 30)
    .put("toString", 40)
    .put("valueOf", 50)
    .put("$prefixed", 60)
    .put("0", 70)
    .put("-1", 80)
    .put("__proto__", 22)

pure def makeQuads(x: int): DivModQuad = {
  negPosQ: (-7) / 2,
  negPosR: (-7) % 2,
  posNegQ: 7 / (-2),
  posNegR: 7 % (-2),
  negNegQ: (-7) / (-2),
  negNegR: (-7) % (-2),
  zeroNegQ: 0 / (-1),
  zeroNegR: 0 % (-1),
  posPosQ: 7 / 2,
  posPosR: 7 % 2,
  zeroMulNeg: x * (-1),
}

pure def makeNums(wei: U256): NumBounds = {
  safeMin: MIN_SAFE_INT,
  safeMax: MAX_SAFE_INT,
  i64Min: MIN_I64,
  i64Max: MAX_I64,
  u64Max: MAX_U64,
  i128Min: MIN_I128,
  i128Max: MAX_I128,
  u128Max: MAX_U128,
  i256Min: MIN_I256,
  i256Max: MAX_I256,
  u256Max: MAX_U256,
  wei: wei,
  i64DivNegPos: (-7) / 2,
  i64ModNegPos: (-7) % 2,
  i128DivPosNeg: 7 / (-2),
  i128ModPosNeg: 7 % (-2),
  i256DivNegNeg: (-7) / (-2),
  i256ModNegNeg: (-7) % (-2),
  u256Div: wei / 3,
  u256Mod: wei % 3,
}

pure val baseList: List[int] = List(10, -20, 30, -40, 50)
pure val baseSetA: Set[int] = Set(1, 2, 3, 4)
pure val baseSetB: Set[int] = Set(3, 4, 5)
pure val basePair: Pair = { a: 7, b: -3 }
pure val baseMap: str -> int = buildAdvMap(Map())
pure val baseShapes: List[Shape] = List(Circle({ r: 4 }), Rect({ w: 3, h: 5 }), Point)

pure val initial: State = {
  quads: makeQuads(0),
  nums: makeNums(1000000000000000000),
  advMap: baseMap,
  advMapLookups: List(
    baseMap.get(""),
    baseMap.get("__proto__"),
    baseMap.get("constructor"),
    baseMap.get("toString"),
    baseMap.get("valueOf"),
    baseMap.get("$prefixed"),
    baseMap.get("0"),
    baseMap.get("-1"),
    baseMap.getOr("missing", -99),
    baseMap.getOr("__proto__", -1),
  ),
  advMapHas: List(
    baseMap.keys().contains(""),
    baseMap.keys().contains("__proto__"),
    baseMap.keys().contains("constructor"),
    baseMap.keys().contains("toString"),
    baseMap.keys().contains("$prefixed"),
    baseMap.keys().contains("0"),
    baseMap.keys().contains("-1"),
    baseMap.keys().contains("hasOwnProperty"),
    baseMap.keys().contains("missing"),
  ),
  listOps: baseList.tail().append(60).concat(List(70, 80)),
  listMapped: baseList.listMap(x => x * 2 + 1),
  listSelected: baseList.select(x => x > 0),
  listFoldSum: baseList.foldl(5, (acc, x) => acc + x),
  listRemovedValid: baseList.removeAt(2),
  listRemovedZero: baseList.removeAt(0),
  listRemovedNeg: baseList.removeAt(-1),
  listRemovedOob: baseList.removeAt(99),
  listNthHits: List(
    baseList.head(),
    baseList.nth(3),
    baseList.nthOr(1, 0),
    baseList.nthOr(-1, -777),
    baseList.nthOr(99, 888),
    baseList.length(),
  ),
  listPreds: List(
    baseList.every(x => x != 0),
    baseList.every(x => x > 0),
    baseList.some(x => x < -30),
    baseList.some(x => x > 100),
    baseList.includes(-20),
    baseList.includes(999),
  ),
  setUnion: baseSetA.union(baseSetB),
  setIntersect: baseSetA.intersect(baseSetB),
  setExclude: baseSetA.exclude(baseSetB),
  setFiltered: baseSetA.filter(x => x % 2 == 0),
  setPreds: List(
    baseSetA.contains(2),
    baseSetA.contains(9),
    baseSetA.forall(x => x > 0),
    baseSetA.forall(x => x < 4),
    baseSetA.exists(x => x == 4),
    baseSetA.exists(x => x == 99),
    Set(3, 4).subseteq(baseSetA),
    baseSetB.subseteq(baseSetA),
    2.in(baseSetA),
    9.in(baseSetA),
  ),
  setEmpty: Set(),
  recUpdated: { ...basePair, b: basePair.a - basePair.b },
  plainSumEq: List(Red == Red, Red != Blue, Green == Blue),
  plainColor: Green,
  taggedList: baseShapes,
  matchResults: List(
    areaOf(Circle({ r: 4 }), 1),
    areaOf(Rect({ w: 3, h: 5 }), 2),
    areaOf(Point, 9),
    areaWithWildcard(Circle({ r: 7 })),
    areaWithWildcard(Rect({ w: 1, h: 2 })),
    areaWithWildcard(Point),
  ),
  logicOps: List(
    true and false,
    true or false,
    not(false),
    false implies false,
    true implies false,
    false iff false,
    true iff false,
    if (3 < 4 and 4 <= 4 and 5 > 4 and 5 >= 5) true else false,
  ),
}

pure def alwaysValid(s: State): bool = s.quads.zeroMulNeg == 0

pure def touch(s: State, k: str, v: int): State = {
  ...s,
  advMap: s.advMap.put(k, v),
}
\`\`\`
`;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ADVERSARIAL_KEYS = [
  "",
  "__proto__",
  "constructor",
  "toString",
  "valueOf",
  "$prefixed",
  "0",
  "-1",
  "alpha",
] as const;

interface GeneratedFuzzExpr {
  readonly index: number;
  readonly source: string;
}

function buildFuzzSpec(count: number, seed: number): { md: string; exprs: GeneratedFuzzExpr[]; batchNames: string[] } {
  const rand = mulberry32(seed);
  const randInt = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
  const nonZeroInt = () => {
    const v = randInt(-25, 25);
    return v === 0 ? (rand() < 0.5 ? -3 : 3) : v;
  };
  const lit = (n: number) => (n < 0 ? `(${n})` : `${n}`);

  const genIntExpr = (depth: number): string => {
    if (depth <= 0) return lit(randInt(-50, 50));
    const kind = randInt(0, 6);
    if (kind === 0) return `(${genIntExpr(depth - 1)} + ${genIntExpr(depth - 1)})`;
    if (kind === 1) return `(${genIntExpr(depth - 1)} - ${genIntExpr(depth - 1)})`;
    if (kind === 2) return `(${lit(randInt(-20, 20))} * ${lit(randInt(-20, 20))})`;
    if (kind === 3) return `(${genIntExpr(depth - 1)} / ${lit(nonZeroInt())})`;
    if (kind === 4) return `(${genIntExpr(depth - 1)} % ${lit(nonZeroInt())})`;
    if (kind === 5) return `(-${genIntExpr(depth - 1)})`;
    return `(if (${genBoolExpr(0)}) ${genIntExpr(depth - 1)} else ${genIntExpr(depth - 1)})`;
  };

  const genBoolExpr = (depth: number): string => {
    const cmp = pick(["<", "<=", ">", ">=", "==", "!="] as const);
    if (depth <= 0) {
      return `(${lit(randInt(-30, 30))} ${cmp} ${lit(randInt(-30, 30))})`;
    }
    const kind = randInt(0, 5);
    if (kind === 0) return `(${genBoolExpr(depth - 1)} and ${genBoolExpr(depth - 1)})`;
    if (kind === 1) return `(${genBoolExpr(depth - 1)} or ${genBoolExpr(depth - 1)})`;
    if (kind === 2) return `not(${genBoolExpr(depth - 1)})`;
    if (kind === 3) return `(${genBoolExpr(depth - 1)} implies ${genBoolExpr(depth - 1)})`;
    if (kind === 4) return `(${genBoolExpr(depth - 1)} iff ${genBoolExpr(depth - 1)})`;
    return `(${genIntExpr(1)} ${cmp} ${genIntExpr(1)})`;
  };

  const genListLit = () => {
    const len = randInt(0, 5);
    const elems = Array.from({ length: len }, () => lit(randInt(-20, 20)));
    return `List(${elems.join(", ")})`;
  };

  const genSetLit = () => {
    const len = randInt(0, 5);
    const elems = Array.from({ length: len }, () => lit(randInt(-10, 10)));
    return `Set(${elems.join(", ")})`;
  };

  const genMapExpr = () => {
    const entries = randInt(1, 4);
    let expr = "Map()";
    for (let i = 0; i < entries; i++) {
      expr += `.put(${JSON.stringify(pick(ADVERSARIAL_KEYS))}, ${lit(randInt(-40, 40))})`;
    }
    return expr;
  };

  const exprs: GeneratedFuzzExpr[] = [];
  for (let i = 0; i < count; i++) {
    const family = i % 6;
    let source: string;
    if (family === 0) {
      source = `FInt({ v: ${genIntExpr(2)} })`;
    } else if (family === 1) {
      source = `FBool({ v: ${genBoolExpr(1)} })`;
    } else if (family === 2) {
      const op = randInt(0, 6);
      const xs = genListLit();
      if (op === 0) source = `FList({ v: ${xs}.append(${lit(randInt(-20, 20))}) })`;
      else if (op === 1) source = `FList({ v: ${xs}.removeAt(${lit(randInt(-2, 6))}) })`;
      else if (op === 2) source = `FList({ v: ${xs}.select(x => x >= ${lit(randInt(-10, 10))}) })`;
      else if (op === 3) source = `FList({ v: ${xs}.listMap(x => x * ${lit(randInt(-4, 4))} + ${lit(randInt(-5, 5))}) })`;
      else if (op === 4) source = `FInt({ v: ${xs}.foldl(${lit(randInt(-10, 10))}, (acc, x) => acc + x) })`;
      else if (op === 5) source = `FInt({ v: ${xs}.nthOr(${lit(randInt(-2, 6))}, ${lit(randInt(-99, 99))}) })`;
      else source = `FBool({ v: ${xs}.${pick(["every", "some"] as const)}(x => x != ${lit(randInt(-10, 10))}) and ${xs}.includes(${lit(randInt(-10, 10))}) })`;
    } else if (family === 3) {
      const a = genSetLit();
      const b = genSetLit();
      const op = randInt(0, 5);
      if (op === 0) source = `FSet({ v: ${a}.union(${b}) })`;
      else if (op === 1) source = `FSet({ v: ${a}.intersect(${b}) })`;
      else if (op === 2) source = `FSet({ v: ${a}.exclude(${b}) })`;
      else if (op === 3) source = `FSet({ v: ${a}.filter(x => x % ${lit(nonZeroInt())} != 0) })`;
      else if (op === 4) source = `FBool({ v: ${a}.forall(x => x > ${lit(randInt(-15, 5))}) or ${b}.exists(x => x == ${lit(randInt(-10, 10))}) })`;
      else source = `FInt({ v: ${a === "Set()" && b === "Set()" ? "emptyIntSet" : a}.union(${b}).size() })`;
    } else if (family === 4) {
      const m = genMapExpr();
      const k = JSON.stringify(pick(ADVERSARIAL_KEYS));
      const op = randInt(0, 2);
      if (op === 0) source = `FMap({ v: ${m} })`;
      else if (op === 1) source = `FInt({ v: ${m}.getOr(${k}, ${lit(randInt(-50, 50))}) })`;
      else source = `FBool({ v: ${m}.keys().contains(${k}) })`;
    } else {
      const variant = randInt(0, 2);
      const item = variant === 0
        ? `ItemA({ n: ${genIntExpr(1)}, label: ${JSON.stringify(pick(ADVERSARIAL_KEYS))} })`
        : variant === 1
          ? `ItemB({ flag: ${genBoolExpr(0)} })`
          : "Empty";
      source = `FInt({ v: evalItem(${item}, { x: ${lit(randInt(-20, 20))}, y: ${lit(randInt(-20, 20))} }) })`;
    }
    exprs.push({ index: i, source });
  }

  const batchSize = 25;
  const batchNames: string[] = [];
  const batchDefs: string[] = [];
  for (let start = 0; start < exprs.length; start += batchSize) {
    const bIdx = batchNames.length;
    const name = `batch_${bIdx}`;
    batchNames.push(name);
    const slice = exprs.slice(start, start + batchSize);
    batchDefs.push(`pure val ${name}: List[FuzzVal] = List(\n  ${slice.map((e) => e.source).join(",\n  ")}\n)`);
  }

  const md = [
    "# Differential Fuzz Batch",
    "",
    "## Types",
    "",
    "### Fuzz value universe",
    "",
    "```quint",
    "type Coords = { x: int, y: int }",
    "type Item = ItemA({ n: int, label: str }) | ItemB({ flag: bool }) | Empty",
    "type FuzzVal =",
    "  | FInt({ v: int })",
    "  | FBool({ v: bool })",
    "  | FList({ v: List[int] })",
    "  | FSet({ v: Set[int] })",
    "  | FMap({ v: str -> int })",
    "type State = { batches: List[List[FuzzVal]] }",
    "```",
    "",
    "## Expressions",
    "",
    "### Evaluator and batches",
    "",
    "```quint",
    "pure def evalItem(it: Item, r: Coords): int = {",
    "  val r2 = { ...r, y: r.x - r.y }",
    "  match it {",
    "    | ItemA(a) => a.n + r2.y + (if (a.label == \"__proto__\") 7 else 1)",
    "    | ItemB(b) => if (b.flag) r2.x * 2 else r2.y * (-1)",
    "    | Empty => r2.x + r2.y",
    "  }",
    "}",
    "",
    "pure val emptyIntSet: Set[int] = Set()",
    "",
    ...batchDefs,
    "",
    `pure val initial: State = { batches: List(${batchNames.join(", ")}) }`,
    "pure def alwaysOk(s: State): bool = s.batches.length() >= 0",
    "pure def noop(s: State): State = s",
    "```",
    "",
  ].join("\n");

  return { md, exprs, batchNames };
}

describe("TargetBackend registry registration", () => {
  it("registers rustTarget and pythonTarget alongside vibelangTarget and tsTarget", async () => {
    const expected = [
      ["vibelang", vibelangTarget],
      ["ts", tsTarget],
      ["rust", rustTarget],
      ["python", pythonTarget],
    ] as const;
    await ensureTargetsLoaded(expected.map(([id]) => id));
    for (const [id, target] of expected) expect(getTarget(id)).toBe(target);
    expect(requireTarget("rust")).toBe(rustTarget);
    expect(requireTarget("python")).toBe(pythonTarget);
    const ids = allTargets().map((t) => t.id);
    for (const [id] of expected) expect(ids).toContain(id);
  });
});

describe("4-way differential equivalence (Quint == TS == Rust == Python)", () => {
  it.concurrent("matches identically across all 4 engines on truncating div/mod, std/num boundaries, adversarial maps, collections, records, and sums", async () => {
    const { specs, models, quintEvaluated } = await compileAndEvalQuint(
      { "spec/corner.md": CORNER_SPEC_MD },
      "corner",
      ["initial"],
    );

    const quintCanonical = canonicalJson(quintEvaluated.initial);

    const [tsMod, rustOut, pyOut] = await Promise.all([
      runTsTarget(models, "corner"),
      runRustEval(
        specs,
        models,
        ["num", "corner"],
        "diff-corner",
        "corner",
        "    let out = corner::initial();",
      ),
      runPythonEval(
        specs,
        models,
        ["num", "corner"],
        "diff-corner",
        "import json\nfrom gen import corner\nprint(json.dumps(corner.encode_state(corner.initial)))",
      ),
    ]);
    const tsInitial = tsMod.initial as { quads: { zeroMulNeg: number }; advMap: Record<string, number> };
    expect(Object.is(tsInitial.quads.zeroMulNeg, 0)).toBe(true);
    expect(Object.getPrototypeOf(tsInitial.advMap)).toBeNull();
    expect(Object.hasOwn(Object.prototype, "__proto__")).toBe(true);
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
    const tsEncoded = (tsMod.encodeState as (s: unknown) => string)(tsInitial);
    expect(tsEncoded).not.toContain("$__proto__");
    expect(tsEncoded).toContain('"$prefixed":60');
    const tsCanonical = canonicalJson(JSON.parse(tsEncoded));
    const rustCanonical = canonicalJson(rustOut);
    const pyCanonical = canonicalJson(pyOut);

    expect(tsCanonical).toBe(quintCanonical);
    expect(rustCanonical).toBe(quintCanonical);
    expect(pyCanonical).toBe(quintCanonical);

    const parsed = JSON.parse(quintCanonical) as {
      quads: Record<string, number>;
      nums: Record<string, string | number>;
      advMap: Record<string, number>;
    };
    expect(parsed.quads).toEqual({
      negPosQ: -3,
      negPosR: -1,
      posNegQ: -3,
      posNegR: 1,
      negNegQ: 3,
      negNegR: -1,
      zeroNegQ: 0,
      zeroNegR: 0,
      posPosQ: 3,
      posPosR: 1,
      zeroMulNeg: 0,
    });
    expect(parsed.nums.safeMin).toBe(-9007199254740991);
    expect(parsed.nums.safeMax).toBe(9007199254740991);
    expect(parsed.nums.i64Min).toBe("-9223372036854775808");
    expect(parsed.nums.i64Max).toBe("9223372036854775807");
    expect(parsed.nums.u64Max).toBe("18446744073709551615");
    expect(parsed.nums.i128Min).toBe((-1n << 127n).toString());
    expect(parsed.nums.u128Max).toBe(((1n << 128n) - 1n).toString());
    expect(parsed.nums.u256Max).toBe(((1n << 256n) - 1n).toString());
    expect(parsed.advMap[""]).toBe(10);
    expect(parsed.advMap["__proto__"]).toBe(22);
    expect(parsed.advMap["constructor"]).toBe(30);
    expect(parsed.advMap["toString"]).toBe(40);
    expect(parsed.advMap["$prefixed"]).toBe(60);
    expect(parsed.advMap["0"]).toBe(70);
    expect(parsed.advMap["-1"]).toBe(80);
  }, 120_000);

  it.concurrent("matches identically across all 4 engines on seeded randomized expressions (VIBESTACK_DIFF_FUZZ_COUNT)", async () => {
    const rawCount = Number.parseInt(process.env.VIBESTACK_DIFF_FUZZ_COUNT ?? "100", 10);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 100;
    const rawSeed = Number.parseInt(process.env.VIBESTACK_DIFF_FUZZ_SEED ?? "42", 10);
    const seed = Number.isFinite(rawSeed) ? rawSeed : 42;

    const { md, exprs } = buildFuzzSpec(count, seed);
    const { specs, models, quintEvaluated } = await compileAndEvalQuint(
      { "spec/fuzz.md": md },
      "fuzz",
      ["initial"],
    );

    const quintBatches = (quintEvaluated.initial as { batches: unknown[][] }).batches.flat();
    expect(quintBatches).toHaveLength(count);

    const [tsMod, rustOut, pyOut] = await Promise.all([
      runTsTarget(models, "fuzz"),
      runRustEval(
        specs,
        models,
        ["fuzz"],
        "diff-fuzz",
        "fuzz",
        "    let out = fuzz::initial();",
      ),
      runPythonEval(
        specs,
        models,
        ["fuzz"],
        "diff-fuzz",
        "import json\nfrom gen import fuzz\nprint(json.dumps(fuzz.encode_state(fuzz.initial)))",
      ),
    ]);
    const fuzzModel = models.get("fuzz")!;
    const fuzzStateVal = fuzzModel.ir.vals.find((v) => v.name === "initial")!;
    const fuzzStateType: Json = fuzzStateVal.typeAnnotation ?? fuzzModel.ir.typeOf(fuzzStateVal.id);
    const tsCanonicalInitial = fuzzModel.canon(fuzzStateType, tsMod.initial) as { batches: unknown[][] };
    const tsBatches = tsCanonicalInitial.batches.flat();
    expect(tsBatches).toHaveLength(count);

    const rustBatches = (rustOut.batches as unknown[][]).flat();
    expect(rustBatches).toHaveLength(count);

    const pyBatches = (pyOut.batches as unknown[][]).flat();
    expect(pyBatches).toHaveLength(count);

    for (let i = 0; i < count; i++) {
      const q = canonicalJson(quintBatches[i]);
      const t = canonicalJson(tsBatches[i]);
      const r = canonicalJson(rustBatches[i]);
      const p = canonicalJson(pyBatches[i]);
      const ctx = `fuzz[${i}] (seed=${seed}): ${exprs[i].source}`;
      expect(t, `TS vs Quint mismatch on ${ctx}`).toBe(q);
      expect(r, `Rust vs Quint mismatch on ${ctx}`).toBe(q);
      expect(p, `Python vs Quint mismatch on ${ctx}`).toBe(q);
    }
  }, 180_000);

  it.concurrent("handles Set().union(Set()).size() cleanly in TS and typed empty set unions across all 4 engines", async () => {
    const polyEmptyMd = [
      "# Empty Set Union Regression",
      "",
      "## Types",
      "",
      "### State",
      "",
      "```quint",
      "type State = { polySize: int, typedSize: int }",
      "pure val emptyIntSet: Set[int] = Set()",
      "pure val initial: State = { polySize: Set().union(Set()).size(), typedSize: emptyIntSet.union(Set()).size() }",
      "pure def alwaysOk(s: State): bool = s.polySize == 0 and s.typedSize == 0",
      "pure def noop(s: State): State = s",
      "```",
      "",
    ].join("\n");

    const typedEmptyMd = [
      "# Typed Empty Set Union Regression",
      "",
      "## Types",
      "",
      "### State",
      "",
      "```quint",
      "type State = { emptyUnionSize: int }",
      "pure val emptyIntSet: Set[int] = Set()",
      "pure val initial: State = { emptyUnionSize: emptyIntSet.union(Set()).size() }",
      "pure def alwaysOk(s: State): bool = s.emptyUnionSize == 0",
      "pure def noop(s: State): State = s",
      "```",
      "",
    ].join("\n");

    const [{ models, quintEvaluated }, bundle] = await Promise.all([
      compileAndEvalQuint({ "spec/emptySet.md": polyEmptyMd }, "emptySet", ["initial"]),
      compileAndEvalQuint({ "spec/empty.md": typedEmptyMd }, "empty", ["initial"]),
    ]);
    const qCanon = canonicalJson(bundle.quintEvaluated.initial);
    const [tsMod, tsTyped, rustTyped, pyTyped] = await Promise.all([
      runTsTarget(models, "emptySet"),
      runTsTarget(bundle.models, "empty"),
      runRustEval(
        bundle.specs,
        bundle.models,
        ["empty"],
        "diff-empty-set",
        "empty",
        "    let out = empty::initial();",
      ),
      runPythonEval(
        bundle.specs,
        bundle.models,
        ["empty"],
        "diff-empty-set",
        "import json\nfrom gen import empty\nprint(json.dumps(empty.encode_state(empty.initial)))",
      ),
    ]);
    expect(canonicalJson(tsMod.initial)).toBe(canonicalJson(quintEvaluated.initial));
    expect(tsMod.initial).toEqual({ polySize: 0, typedSize: 0 });
    expect(canonicalJson(tsTyped.initial)).toBe(qCanon);
    expect(canonicalJson(rustTyped)).toBe(qCanon);
    expect(canonicalJson(pyTyped)).toBe(qCanon);
    expect(JSON.parse(qCanon)).toEqual({ emptyUnionSize: 0 });
  }, 120_000);
});
