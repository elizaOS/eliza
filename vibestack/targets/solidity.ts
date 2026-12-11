import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { entry, recall, store } from "../cache.ts";
import { emitSolidityOwner } from "../gen/solidity.ts";
import { policyLintStageFailure } from "../lint-polyglot.ts";
import { exec } from "../run.ts";
import type { TestProfile } from "../testing/profile.ts";
import { fileDigestIfExists } from "../util.ts";
import {
  collectOwnerFiles,
  computeOwnerFastStamps,
  computeOwnerFingerprint,
  findBinaryIn,
  probeToolVersion,
} from "./shared.ts";
import type {
  StageOutcome,
  TargetBackend,
  TargetFingerprint,
  TestRequest,
  TypecheckRequest,
  VerifyRequest,
} from "./types.ts";

const SOLIDITY_EXTENSIONS = [".sol"] as const;
const SOLIDITY_MANIFESTS = ["foundry.toml", "remappings.txt"] as const;
const SOLIDITY_LOCKFILES = [".gitmodules"] as const;
const SOLIDITY_IGNORE_DIRS = ["out", "cache", "broadcast", "lib"] as const;
const SKIP_DIRS = new Set(["out", "cache", "broadcast", "lib", ".git", "node_modules", ".spec-cache", ".turbo"]);

export interface ForgeTestSummary {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly failures: readonly string[];
}

export interface HalmosResult {
  readonly ok: boolean;
  readonly passed: number;
  readonly failed: number;
  readonly counterexamples: readonly { readonly test: string; readonly detail: string }[];
}

export interface WagmiSyncResult {
  readonly checked: boolean;
  readonly ok: boolean;
  readonly message?: string;
}

const findBinary = findBinaryIn;

function foundryExtraDirs(): string[] {
  return [path.join(os.homedir(), ".foundry", "bin"), path.join(os.homedir(), ".local", "bin")];
}

const isSolidityFile = (name: string): boolean =>
  name.endsWith(".sol") || name === "foundry.toml" || name === "remappings.txt" || name === ".gitmodules";

function collectSolidityFiles(dir: string): string[] {
  return collectOwnerFiles(dir, SKIP_DIRS, isSolidityFile);
}

function solidityFastStamps(root: string, ownerDir: string, clock?: { maxCtimeMs: number }): readonly [string, string][] {
  const extraDirs = foundryExtraDirs();
  return computeOwnerFastStamps(
    root,
    collectSolidityFiles(ownerDir),
    clock,
    ["forge", "anvil", "halmos"].map((name) => ({ name, path: findBinary(name, extraDirs) })),
  );
}

function solidityInputFingerprint(ownerDir: string, kind: "types" | "tests" | "driver", mode: TestProfile): string | undefined {
  return computeOwnerFingerprint(ownerDir, collectSolidityFiles(ownerDir), "solidity-v1", kind, mode);
}

function toolVersion(name: string, args: string[], cwd: string): Promise<string | undefined> {
  return probeToolVersion(findBinary(name, foundryExtraDirs()), args, cwd);
}

async function fingerprintSolidity(ownerDir: string): Promise<TargetFingerprint> {
  const cwd = fs.existsSync(ownerDir) ? ownerDir : process.cwd();
  const [forgeVer, halmosVer] = await Promise.all([
    toolVersion("forge", ["--version"], cwd),
    toolVersion("halmos", ["--version"], cwd),
  ]);
  const extra: Record<string, string> = {};
  if (halmosVer) extra.halmos = halmosVer;
  for (const manifest of ["foundry.toml", "remappings.txt", ".gitmodules"]) {
    const full = path.join(ownerDir, manifest);
    if (fs.existsSync(full)) extra[manifest] = fileDigestIfExists(full);
  }
  return {
    id: "solidity",
    version: forgeVer ?? "unknown",
    extra,
  };
}

function findWagmiConfigs(root: string): string[] {
  const found: string[] = [];
  const names = ["wagmi.config.ts", "wagmi.config.js", "wagmi.config.mjs"];
  const scanDir = (dir: string, depth: number) => {
    if (!fs.existsSync(dir) || depth > 2) return;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) found.push(candidate);
    }
    if (depth === 2) return;
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!item.isDirectory() || SKIP_DIRS.has(item.name) || item.name.startsWith(".")) continue;
      scanDir(path.join(dir, item.name), depth + 1);
    }
  };
  scanDir(root, 0);
  return found;
}

function canonicalizeAbiParam(param: Record<string, unknown>): string {
  const base = String(param.type ?? "");
  if (Array.isArray(param.components) && param.components.length > 0) {
    const inner = param.components
      .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null)
      .map(canonicalizeAbiParam)
      .join(",");
    return `${base}(${inner})`;
  }
  return base;
}

function canonicalizeAbiEntries(abi: unknown): { key: string; entry: Record<string, unknown> }[] {
  if (!Array.isArray(abi)) return [];
  return abi
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => {
      const type = String(item.type ?? "");
      const name = String(item.name ?? "");
      const inputs = Array.isArray(item.inputs)
        ? item.inputs
          .filter((inp): inp is Record<string, unknown> => typeof inp === "object" && inp !== null)
          .map(canonicalizeAbiParam)
        : [];
      const outputs = Array.isArray(item.outputs)
        ? item.outputs
          .filter((out): out is Record<string, unknown> => typeof out === "object" && out !== null)
          .map(canonicalizeAbiParam)
        : [];
      const key = `${type}:${name}(${inputs.join(",")})${outputs.length ? `->(${outputs.join(",")})` : ""}`;
      return {
        key,
        entry: { type, name, inputs, ...(outputs.length ? { outputs } : {}) },
      };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}

function canonicalizeAbi(abi: unknown): string {
  return JSON.stringify(canonicalizeAbiEntries(abi).map((e) => e.entry));
}

function tsExprToValue(node: ts.Expression): unknown {
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) {
    return tsExprToValue(node.expression);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map((el) => (ts.isExpression(el) ? tsExprToValue(el) : undefined));
  }
  if (ts.isObjectLiteralExpression(node)) {
    const out: Record<string, unknown> = {};
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      let key: string | undefined;
      if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) || ts.isNumericLiteral(prop.name)) {
        key = prop.name.text;
      }
      if (key !== undefined) out[key] = tsExprToValue(prop.initializer);
    }
    return out;
  }
  return undefined;
}

function extractAbisFromTs(source: string): unknown[][] {
  const sf = ts.createSourceFile("wagmi.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: unknown[][] = [];
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const val = tsExprToValue(node.initializer);
      if (Array.isArray(val) && val.some((item) => typeof item === "object" && item !== null && "type" in item)) {
        found.push(val);
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

export function checkWagmiAbiSync(root: string, ownerDir: string): WagmiSyncResult {
  const configs = findWagmiConfigs(root);
  if (!configs.length) return { checked: false, ok: true };

  const outDir = path.join(ownerDir, "out");
  if (!fs.existsSync(outDir)) return { checked: false, ok: true };

  const abiFiles: { name: string; abi: unknown[] }[] = [];
  const walkOut = (dir: string) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        walkOut(full);
      } else if (item.isFile() && item.name.endsWith(".abi.json")) {
        try {
          const parsed = JSON.parse(fs.readFileSync(full, "utf8")) as unknown;
          if (Array.isArray(parsed)) {
            abiFiles.push({ name: item.name.replace(/\.abi\.json$/, ""), abi: parsed });
          }
        } catch {
          continue;
        }
      }
    }
  };
  walkOut(outDir);
  if (!abiFiles.length) return { checked: false, ok: true };

  for (const configFile of configs) {
    const configDir = path.dirname(configFile);
    const configText = fs.readFileSync(configFile, "utf8");
    const outMatch = configText.match(/out\s*:\s*["'`]([^"'`]+)["'`]/);
    const outRel = outMatch?.[1] ?? "src/gen/wagmi.ts";
    const wagmiOut = path.resolve(configDir, outRel);
    if (!fs.existsSync(wagmiOut)) {
      return {
        checked: true,
        ok: false,
        message: `wagmi ABI output ${path.relative(root, wagmiOut)} is missing; run \`pnpm exec wagmi generate\``,
      };
    }
    const generatedText = fs.readFileSync(wagmiOut, "utf8");
    const extractedAbis = extractAbisFromTs(generatedText);
    const canonicalGeneratedAbis = new Set(extractedAbis.map((arr) => canonicalizeAbi(arr)));
    const allGeneratedKeys = new Set(extractedAbis.flatMap((arr) => canonicalizeAbiEntries(arr).map((e) => e.key)));

    for (const artifact of abiFiles) {
      const expectedCanon = canonicalizeAbi(artifact.abi);
      if (!expectedCanon || expectedCanon === "[]") continue;
      if (canonicalGeneratedAbis.has(expectedCanon)) continue;
      const expectedEntries = canonicalizeAbiEntries(artifact.abi);
      const missingEntry = expectedEntries.find((e) => !allGeneratedKeys.has(e.key));
      return {
        checked: true,
        ok: false,
        message: missingEntry
          ? `wagmi ABI output ${path.relative(root, wagmiOut)} is out of sync with ${artifact.name} (missing or mismatched ${missingEntry.key}); run \`pnpm exec wagmi generate\``
          : `wagmi ABI output ${path.relative(root, wagmiOut)} is out of sync with ${artifact.name} (canonical ABI mismatch); run \`pnpm exec wagmi generate\``,
      };
    }
  }

  return { checked: true, ok: true };
}

export function parseForgeTestJson(stdout: string): ForgeTestSummary {
  const lines = stdout.trim().split("\n").reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, { test_results?: Record<string, { status?: string; reason?: string | null }> }>;
      let passed = 0;
      let failed = 0;
      let skipped = 0;
      const failures: string[] = [];
      for (const [suite, body] of Object.entries(parsed)) {
        const results = body?.test_results;
        if (!results || typeof results !== "object") continue;
        for (const [testName, res] of Object.entries(results)) {
          const status = String(res?.status ?? "").toLowerCase();
          if (status === "success") {
            passed++;
          } else if (status === "skipped") {
            skipped++;
          } else {
            failed++;
            failures.push(`${suite}::${testName}${res?.reason ? ` (${res.reason})` : ""}`);
          }
        }
      }
      return { passed, failed, skipped, failures };
    } catch {
      continue;
    }
  }
  return { passed: 0, failed: 0, skipped: 0, failures: [] };
}

export function parseHalmosOutput(output: string): HalmosResult {
  let passed = 0;
  let failed = 0;
  const counterexamples: { test: string; detail: string }[] = [];
  const lines = output.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/\[PASS\]/.test(line)) {
      passed++;
    } else if (/\[FAIL\]/.test(line)) {
      failed++;
      const testMatch = line.match(/\[FAIL\]\s+([^\s(]+)/);
      const test = testMatch?.[1] ?? "check";
      const detailLines = [line.trim()];
      while (i + 1 < lines.length && /^\s+(?:Counterexample|p_|├|└|│)/.test(lines[i + 1])) {
        i++;
        detailLines.push(lines[i].trim());
      }
      counterexamples.push({ test, detail: detailLines.join("\n") });
    }
  }
  return { ok: failed === 0, passed, failed, counterexamples };
}

function hasHalmosTests(ownerDir: string): boolean {
  const testDir = path.join(ownerDir, "test");
  if (!fs.existsSync(testDir)) return false;
  const files = collectSolidityFiles(testDir);
  return files.some((file) => {
    if (file.endsWith(".halmos.t.sol")) return true;
    try {
      return /\bfunction\s+check_[A-Za-z0-9_]+\s*\(/.test(fs.readFileSync(file, "utf8"));
    } catch {
      return false;
    }
  });
}

async function prepareFoundryStage(
  ownerDir: string,
  kind: "types" | "tests",
  mode: TestProfile,
): Promise<{ forgeExe: string; fp: TargetFingerprint; inputs: string | undefined } | StageOutcome | undefined> {
  if (!fs.existsSync(path.join(ownerDir, "foundry.toml"))) return undefined;
  const forgeExe = findBinary("forge", foundryExtraDirs());
  if (!forgeExe) {
    return {
      ok: false,
      summary: "forge is not installed",
      detail: "Install Foundry (https://book.getfoundry.sh) and ensure `forge` is on PATH.",
      cacheable: false,
    };
  }
  return {
    forgeExe,
    fp: await fingerprintSolidity(ownerDir),
    inputs: solidityInputFingerprint(ownerDir, kind, mode),
  };
}

async function typecheckSolidityOwner(req: TypecheckRequest): Promise<StageOutcome | undefined> {
  const prep = await prepareFoundryStage(req.ownerDir, "types", "normal");
  if (!prep || "ok" in prep) return prep;
  const { forgeExe, fp, inputs } = prep;
  const kept = inputs
    ? await entry(req.root, "types", req.dirPrefix, { format: "solidity-types-v2", fp: JSON.stringify(fp), inputs })
    : undefined;
  if (kept && recall<boolean>(req.memory, kept)) {
    const wagmi = checkWagmiAbiSync(req.root, req.ownerDir);
    if (!wagmi.ok) {
      return {
        ok: false,
        summary: "wagmi ABI output is out of sync with Foundry artifacts",
        detail: wagmi.message ?? "Run `pnpm exec wagmi generate`.",
        cacheable: false,
      };
    }
    return {
      ok: true,
      summary: "Solidity contracts pass policy lint and forge build",
      detail: "",
      cacheable: true,
    };
  }

  const policyFailure = await policyLintStageFailure(req.ownerDir, "solidity");
  if (policyFailure) return policyFailure;

  const built = await exec(
    forgeExe,
    ["build", "--deny-warnings", "--sizes", "--extra-output-files", "abi"],
    req.ownerDir,
    process.env,
    undefined,
    req.memory.actionSignal,
  );
  const output = `${built.stdout}\n${built.stderr}`.trim();
  if (built.status !== 0 || built.stopped) {
    return {
      ok: false,
      summary: "Solidity contracts failed forge build",
      detail: built.stopped ? `${built.stopped}\n${output}`.trim() : output,
      cacheable: false,
    };
  }

  const wagmi = checkWagmiAbiSync(req.root, req.ownerDir);
  if (!wagmi.ok) {
    return {
      ok: false,
      summary: "wagmi ABI output is out of sync with Foundry artifacts",
      detail: wagmi.message ?? "Run `pnpm exec wagmi generate`.",
      cacheable: false,
    };
  }

  if (kept) store(req.memory, kept, true);
  return {
    ok: true,
    summary: "Solidity contracts pass policy lint and forge build",
    detail: "",
    cacheable: true,
  };
}

async function testSolidityOwner(req: TestRequest): Promise<StageOutcome | undefined> {
  const prep = await prepareFoundryStage(req.ownerDir, "tests", req.mode);
  if (!prep || "ok" in prep) return prep;
  const { forgeExe, fp, inputs } = prep;
  const kept = !req.fresh && inputs
    ? await entry(req.root, "tests", req.dirPrefix, { format: "solidity-tests-v1", fp: JSON.stringify(fp), inputs, mode: req.mode })
    : undefined;
  if (kept && recall<boolean>(req.memory, kept)) {
    return { ok: true, summary: "Foundry tests pass (cached)", detail: "", cacheable: true };
  }

  const r = await exec(forgeExe, ["test", "--json"], req.ownerDir, process.env, undefined, req.memory.actionSignal);
  const ok = r.status === 0 && !r.stopped;
  const parsed = parseForgeTestJson(r.stdout);
  if (ok && kept) store(req.memory, kept, true);

  const summary = ok
    ? `Foundry tests pass (${parsed.passed} passed${parsed.skipped ? `, ${parsed.skipped} skipped` : ""})`
    : `Foundry tests failed (${parsed.failed || 1} failed)`;
  const detail = ok
    ? ""
    : parsed.failures.length
      ? parsed.failures.join("\n")
      : `${r.stdout}\n${r.stderr}`.trim();

  return { ok, summary, detail, cacheable: ok };
}

async function verifySolidityOwner(req: VerifyRequest): Promise<StageOutcome | undefined> {
  if (req.owner.stages.verify !== "halmos") return undefined;

  const halmosExe = findBinary("halmos", foundryExtraDirs());
  if (!halmosExe) {
    const strict = Boolean(process.env.CI);
    return {
      ok: !strict,
      summary: strict
        ? "halmos is not installed (required when verify is \"halmos\" in CI)"
        : "Halmos skipped (not installed; install with `uv tool install halmos`)",
      detail: "Install Halmos with `uv tool install halmos` or `pip install halmos` to run symbolic verification.",
      cacheable: false,
    };
  }

  if (!hasHalmosTests(req.ownerDir)) {
    return {
      ok: true,
      summary: "Halmos found no check_* harnesses",
      detail: "",
      cacheable: true,
    };
  }

  const loopBound = process.env.VIBESTACK_NIGHTLY === "1" ? "4" : "2";
  const fp = await fingerprintSolidity(req.ownerDir);
  const inputs = solidityInputFingerprint(req.ownerDir, "tests", "normal");
  const kept = inputs
    ? await entry(req.root, "action", `solidity-verify:${req.dirPrefix}`, {
      format: "solidity-verify-halmos-v1",
      fp: JSON.stringify(fp),
      inputs,
      loopBound,
    }, false)
    : undefined;
  const cachedSummary = kept ? recall<string>(req.memory, kept) : undefined;
  if (cachedSummary) {
    return {
      ok: true,
      summary: `${cachedSummary} (cached)`,
      detail: "",
      cacheable: true,
    };
  }

  const r = await exec(
    halmosExe,
    ["--root", req.ownerDir, "--solver-timeout-assertion", "30000", "--loop", loopBound],
    req.ownerDir,
    process.env,
    undefined,
    req.memory.actionSignal,
  );
  const output = `${r.stdout}\n${r.stderr}`.trim();
  const parsed = parseHalmosOutput(output);
  const ok = r.status === 0 && !r.stopped && parsed.ok;

  if (!ok) {
    const ruleOrigins = new Map<string, string>();
    for (const model of req.models.values()) {
      for (const rule of [...model.always, ...model.steps.map((s) => s.name)]) {
        const orig = model.ir.origin(rule);
        if (orig) ruleOrigins.set(rule.toLowerCase(), `${model.source}, "${orig.rule}"`);
      }
    }
    const cited = parsed.counterexamples.map((cx) => {
      const ruleName = cx.test.replace(/^check_/, "").toLowerCase();
      const citation = ruleOrigins.get(ruleName);
      return citation ? `${cx.test} (${citation})\n${cx.detail}` : `${cx.test}\n${cx.detail}`;
    });
    return {
      ok: false,
      summary: `Halmos found ${parsed.failed || 1} counterexample(s)`,
      detail: cited.length ? cited.join("\n\n") : output,
      cacheable: false,
    };
  }

  const okSummary = `Halmos verified ${parsed.passed} check(s) (loop bound ${loopBound})`;
  if (kept) store(req.memory, kept, okSummary);
  return {
    ok: true,
    summary: okSummary,
    detail: "",
    cacheable: true,
  };
}

export const solidityTarget: TargetBackend = {
  id: "solidity",
  label: "Solidity (Foundry)",
  mode: "contract-conformance",
  extensions: SOLIDITY_EXTENSIONS,
  manifestFiles: SOLIDITY_MANIFESTS,
  lockFiles: SOLIDITY_LOCKFILES,
  ignoreDirs: SOLIDITY_IGNORE_DIRS,
  emitOwner: emitSolidityOwner,
  typecheck: typecheckSolidityOwner,
  runTests: testSolidityOwner,
  verify: verifySolidityOwner,
  fingerprint: fingerprintSolidity,
  fastStamps: solidityFastStamps,
  inputFingerprint: solidityInputFingerprint,
  isTestFile(relPosixPath: string): boolean {
    return /\.t\.sol$/.test(relPosixPath);
  },
};
