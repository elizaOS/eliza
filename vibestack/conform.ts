import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { serialize } from "node:v8";
import { withTracesTools } from "./cache.ts";
import { isProbeRawExplicitlyDisabled, type ResolvedDriverConfig, type ResolvedOwnerConfig } from "./config.ts";
import { canonical, compareObservation, departure, planModel, receiptProblem, transition, type Found, type Line, type Oracle, type Sent } from "./conformance.ts";
import type { Model } from "./gen.ts";
import { heading, type Spec } from "./parse.ts";
import { exec, runDriver } from "./run.ts";
import type { Step } from "./simulate.ts";
import { resolveDirectCargoCommand } from "./targets/shared.ts";
import { profile, type TestProfile } from "./testing/profile.ts";
import { pythonImports, scanPythonLines } from "./testing/python-evidence.ts";
import { rustCodeLines, rustPaths } from "./testing/rust-lex.ts";
import { traceDigest } from "./trace-values.ts";
import { cachedFileData, COUNTEREXAMPLES, discoverCargoWorkspaceMembers, DRIVERS, fileDigest, filesUnder, indent, invalidateCheckInputs, packageRunsFormalTools, readCargoPackageName, testInputs, TRACES, workspacePackages, type Remember, type Reported } from "./util.ts";

export type Simulated = Found<any> & { traces: Sent<any>[][] };
export interface Machine { domain: Oracle<any, any>; model: Model; found: Simulated }

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function conformanceFound(model: Model, spec: Spec, traces: Step[][], witnesses: { w: string; trace: Step[] }[]): Simulated {
  const events = new Map<string, any>();
  const sampleByType = new Map<string, any>();
  for (const trace of traces) {
    for (const { event } of trace) {
      if (!event) continue;
      const key = canonical(event, "scalar");
      if (!events.has(key)) events.set(key, event);
      const type = String(event.type ?? "");
      if (type && !sampleByType.has(type)) sampleByType.set(type, event);
    }
  }
  const transitionByGuard = new Map(model.transitions.filter((t) => t.guard).map((t) => [t.guard!, t]));
  for (const trace of traces) {
    for (const { evaluated } of trace) {
      if (!evaluated) continue;
      const t = transitionByGuard.get(evaluated.name);
      const sample = t ? sampleByType.get(t.name) : undefined;
      if (t && sample) {
        const event = { ...sample, ...evaluated.picks };
        const key = canonical(event, "scalar");
        if (!events.has(key)) events.set(key, event);
      }
    }
  }
  const rawTraces = traces.map((trace) => trace.flatMap((step) => step.event ? [step.event] : [])).filter((trace) => trace.length > 0);
  const byTransition = new Map<string, Sent<any>[]>();
  for (const trace of rawTraces) {
    for (let i = 0; i < trace.length; i++) {
      const type = String(trace[i]?.type ?? "");
      if (!type) continue;
      const existing = byTransition.get(type);
      if (!existing || i + 1 < existing.length) byTransition.set(type, trace.slice(0, i + 1));
    }
  }
  const keptTraces = new Map<string, Sent<any>[]>();
  for (const trace of [...byTransition.values(), ...rawTraces]) {
    if (keptTraces.size >= 100) break;
    keptTraces.set(canonical(trace, "scalar"), trace);
  }
  return {
    spec: model.name, source: model.source, sender: !!model.sender, shape: model.shape!, outputShape: model.outputShape,
    transitions: model.transitions.map((t) => t.name),
    events: [...events.entries()].sort(([a], [b]) => compareText(a, b)).map(([, event]) => event),
    journeys: witnesses.flatMap(({ w, trace }) => {
      const rule = spec.rules.find((r) => r.defs.includes(w));
      return rule ? [{ story: rule.story, rule: heading(rule), events: trace.flatMap((step) => step.event ? [step.event] : []) }] : [];
    }),
    traces: [...keptTraces.values()],
  };
}

/** gen/<name>.conformance.ts: the types a test/drivers/<name>.ts is written to, over a copy of conformance.ts. */
export function writeConformance(model: Model, write: (name: string, text: string) => void) {
  if (!model.stateType || !model.transitions.length) return;
  write("_conformance.ts", fs.readFileSync(path.join(import.meta.dirname, "conformance.ts"), "utf8"));
  write(`${model.name}.conformance.ts`, [
    `// Generated from ${model.source}; do not edit. What test/drivers/${model.name}.ts exports, as \`driver\` and \`options\`.`,
    `import type * as oracle from "./${model.name}.ts";`,
    `import type { Driver as Reaching, Options as Choosing } from "./_conformance.ts";`,
    `type State = typeof oracle.initial;`,
    `type Event = Parameters<typeof oracle.step>[1];`,
    `export type Driver<V = State> = Reaching<Event, V>;`,
    `export type Options<V = State> = Choosing<State, V, Event>;`,
    "",
  ].join("\n"));
}

const DEFAULT_ANSWER_TIMEOUT_MS = 10_000;
const MAX_ANSWER_TIMEOUT_MS = 300_000;
const MAX_DRIVER_STDERR_BYTES = 65_536;
const MAX_DRIVER_LINE_BYTES = 4 * 1024 * 1024;
const ALLOWED_RESPONSE_KEYS = new Set(["state", "out", "receipts", "outcome"]);

const bigintReplacer = (_key: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value);
const stringifyWire = (value: unknown) => JSON.stringify(value, bigintReplacer);

export interface ExternalDriverEntry {
  readonly specName: string;
  readonly label: string;
  readonly config?: ResolvedDriverConfig;
}

export function resolveExternalDrivers(
  ownerDrivers?: Readonly<Record<string, ResolvedDriverConfig>>,
  scripts?: Readonly<Record<string, unknown>>,
): ExternalDriverEntry[] {
  const merged = new Map<string, ExternalDriverEntry>();
  if (scripts) {
    for (const [scriptName, command] of Object.entries(scripts)) {
      if (!scriptName.startsWith("driver:")) continue;
      const specName = scriptName.slice("driver:".length);
      merged.set(specName, {
        specName,
        label: `script ${scriptName}`,
        config: typeof command === "string"
          ? { command, timeoutMs: DEFAULT_ANSWER_TIMEOUT_MS, cache: true, probeRaw: false, cwd: "." }
          : undefined,
      });
    }
  }
  if (ownerDrivers) {
    for (const [specName, config] of Object.entries(ownerDrivers)) {
      merged.set(specName, {
        specName,
        label: `driver ${specName}`,
        config,
      });
    }
  }
  return [...merged.values()];
}

interface DriverRequest {
  reset?: true;
  keys?: string[];
  event?: unknown;
  raw?: unknown;
  by?: unknown;
  key?: string;
}

interface DriverResponse {
  state: unknown;
  out?: unknown;
  receipts?: unknown;
  outcome?: "accepted" | "refused";
}

function createBoundedLineReader(stream: NodeJS.ReadableStream, maxLineBytes: number) {
  const queued: string[] = [];
  let pendingBytes = 0;
  let chunks: Buffer[] = [];
  let done = false;
  let failure: Error | undefined;
  let waiter: { resolve: (res: IteratorResult<string, undefined>) => void; reject: (err: Error) => void } | undefined;

  const flush = () => {
    if (!waiter) return;
    if (queued.length) {
      const next = waiter;
      waiter = undefined;
      next.resolve({ value: queued.shift()!, done: false });
      return;
    }
    if (failure) {
      const next = waiter;
      waiter = undefined;
      next.reject(failure);
      return;
    }
    if (done) {
      const next = waiter;
      waiter = undefined;
      next.resolve({ value: undefined, done: true });
    }
  };

  const failStream = (err: Error) => {
    if (failure) return;
    failure = err;
    done = true;
    chunks = [];
    pendingBytes = 0;
    flush();
  };

  stream.on("data", (chunk: Buffer | string) => {
    if (failure || done) return;
    let buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    while (buf.length > 0) {
      const nl = buf.indexOf(0x0a);
      if (nl === -1) {
        pendingBytes += buf.length;
        if (pendingBytes > maxLineBytes) {
          failStream(new Error(`the driver output line exceeded ${Math.round(maxLineBytes / (1024 * 1024))} MiB`));
          return;
        }
        chunks.push(buf);
        return;
      }
      const piece = buf.subarray(0, nl);
      if (pendingBytes + piece.length > maxLineBytes) {
        failStream(new Error(`the driver output line exceeded ${Math.round(maxLineBytes / (1024 * 1024))} MiB`));
        return;
      }
      chunks.push(piece);
      let line = Buffer.concat(chunks, pendingBytes + piece.length).toString("utf8");
      if (line.endsWith("\r")) line = line.slice(0, -1);
      chunks = [];
      pendingBytes = 0;
      queued.push(line);
      flush();
      buf = buf.subarray(nl + 1);
    }
  });

  stream.on("end", () => {
    if (!failure && pendingBytes > 0) {
      let line = Buffer.concat(chunks, pendingBytes).toString("utf8");
      if (line.endsWith("\r")) line = line.slice(0, -1);
      chunks = [];
      pendingBytes = 0;
      queued.push(line);
    }
    done = true;
    flush();
  });

  stream.on("error", (err: Error) => failStream(err));

  return {
    next(): Promise<IteratorResult<string, undefined>> {
      if (queued.length) return Promise.resolve({ value: queued.shift()!, done: false });
      if (failure) return Promise.reject(failure);
      if (done) return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve, reject) => { waiter = { resolve, reject }; });
    },
    close() {
      done = true;
      chunks = [];
      pendingBytes = 0;
      flush();
    },
  };
}

function resolveDriverCwd(root: string, cfg: ResolvedDriverConfig): string {
  const resolvedRoot = path.resolve(root);
  const driverCwd = cfg.cwd && cfg.cwd !== "." ? path.resolve(resolvedRoot, cfg.cwd) : resolvedRoot;
  if (driverCwd !== resolvedRoot && !driverCwd.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`driver cwd "${cfg.cwd}" escapes project root`);
  }
  return driverCwd;
}

/** A real program, one JSON answer for each reset/event/raw request (JSONL v1/v2). */
function driver(child: ChildProcessWithoutNullStreams, cfg: ResolvedDriverConfig) {
  const timeoutMs = Math.min(MAX_ANSWER_TIMEOUT_MS, Math.max(100, cfg.timeoutMs || DEFAULT_ANSWER_TIMEOUT_MS));
  let stderr = "";
  let launchError: Error | undefined;
  child.on("error", (error) => { launchError = error; });
  child.stderr.on("data", (data) => { stderr = (stderr + data).slice(-MAX_DRIVER_STDERR_BYTES); });
  child.stdin.on("error", () => {});
  const reader = createBoundedLineReader(child.stdout, MAX_DRIVER_LINE_BYTES);
  let requestNumber = 0;
  const ask = async (request: DriverRequest): Promise<DriverResponse> => {
    if (launchError) throw launchError;
    const reqText = stringifyWire(request);
    requestNumber++;
    child.stdin.write(`${reqText}\n`);
    let timer: NodeJS.Timeout | undefined;
    let answer: IteratorResult<string, undefined> | undefined;
    try {
      answer = await Promise.race([
        reader.next(),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); }),
      ]);
    } catch (error) {
      clearTimeout(timer);
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`${msg} to ${reqText}${stderr ? `; stderr: ${stderr}` : ""}`, { cause: error });
    }
    clearTimeout(timer);
    const fail = (message: string): never => { throw new Error(`${message} to ${reqText}${stderr ? `; stderr: ${stderr}` : ""}`); };
    if (!answer || answer.done) {
      return fail((launchError as Error | undefined)?.message ?? (answer ? "the driver ended without an answer" : `the driver did not answer within ${timeoutMs / 1000} seconds on request ${requestNumber}`));
    }
    let value: any;
    try { value = JSON.parse(answer.value); } catch { return fail("the driver did not answer with JSON"); }
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "state")
      || Object.keys(value).some((key) => !ALLOWED_RESPONSE_KEYS.has(key))) {
      return fail("the driver must answer with {state: ..., out?: ..., receipts?: ..., outcome?: \"accepted\" | \"refused\"}");
    }
    if (Object.hasOwn(value, "outcome") && value.outcome !== "accepted" && value.outcome !== "refused") {
      return fail("the driver outcome must be \"accepted\" or \"refused\"");
    }
    return value as DriverResponse;
  };
  return { ask, end: () => reader.close() };
}

type ExternalTraceStep = [key: string, payload: Record<string, unknown>];

function resolveDirectPythonCommand(command: string, cwd: string): string {
  const match = /^((?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)uv\s+run(?:\s+(?:--no-sync|--frozen|--quiet|-q))*\s+python3?(?:\s+([\s\S]*))?$/.exec(command.trim());
  if (!match) return command;
  const venvRel = process.platform === "win32" ? path.join(".venv", "Scripts", "python.exe") : path.join(".venv", "bin", "python");
  let venvPython: string | undefined;
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(dir, venvRel);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      venvPython = candidate;
      break;
    } catch { /* walk up */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!venvPython) return command;
  const envPrefix = match[1] ?? "";
  const tail = match[2] ? ` ${match[2]}` : "";
  return `${envPrefix}${JSON.stringify(venvPython)}${tail}`;
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

async function executeExternalStep(
  program: ReturnType<typeof driver>,
  machine: Machine,
  states: Map<string, unknown>,
  key: string,
  payload: Record<string, unknown>,
  multiEntity: boolean,
  lines: Record<string, unknown>[],
  traceLabel: string,
  meta?: { sawOutcome: boolean },
): Promise<string | undefined> {
  const { domain, model, found } = machine;
  if (!states.has(key)) states.set(key, domain.initial);
  const current = states.get(key)!;
  if (Object.hasOwn(payload, "__raw")) {
    const req: DriverRequest = {
      raw: payload.__raw,
      ...(model.sender ? { by: payload.by } : {}),
      ...(multiEntity ? { key } : {}),
    };
    const answer = await program.ask(req);
    if (meta && answer.outcome !== undefined) meta.sawOutcome = true;
    lines.push({ ...req, ...answer });
    if (Object.hasOwn(payload, "__extraCleanEvent")) {
      const cleanEvent = payload.__extraCleanEvent as Record<string, unknown>;
      const applied = transition(domain, found, current, cleanEvent, payload.by);
      if (typeof applied === "string") return applied;
      if (answer.outcome === "accepted") {
        if (!applied.allowed) {
          return `${traceLabel}, line ${lines.length}: extra-field raw input was accepted when spec refuses clean event\n${lines.map(stringifyWire).join("\n")}`;
        }
        states.set(key, applied.after);
        const problem = compareObservation(domain, found, applied.after, answer.state);
        if (problem) return `${traceLabel}, line ${lines.length}: extra-field raw input diverged from clean event: ${problem}\n${lines.map(stringifyWire).join("\n")}`;
        return undefined;
      }
      const problem = compareObservation(domain, found, current, answer.state);
      if (problem) return `${traceLabel}, line ${lines.length}: refused extra-field raw input changed state: ${problem}\n${lines.map(stringifyWire).join("\n")}`;
      return undefined;
    }
    if (answer.outcome !== undefined && answer.outcome !== "refused") {
      return `${traceLabel}, line ${lines.length}: malformed raw input was ${answer.outcome}, expected refused\n${lines.map(stringifyWire).join("\n")}`;
    }
    const problem = compareObservation(domain, found, current, answer.state);
    if (problem) return `${traceLabel}, line ${lines.length}: malformed raw input changed state: ${problem}\n${lines.map(stringifyWire).join("\n")}`;
    return undefined;
  }
  const { by, ...event } = payload;
  const req: DriverRequest = {
    event,
    ...(model.sender ? { by } : {}),
    ...(multiEntity ? { key } : {}),
  };
  const answer = await program.ask(req);
  if (meta && answer.outcome !== undefined) meta.sawOutcome = true;
  const line = { ...req, ...answer };
  lines.push(line);
  const applied = transition(domain, found, current, event, by);
  if (typeof applied === "string") return applied;
  if (answer.outcome !== undefined && applied.allowed !== (answer.outcome === "accepted")) {
    return `${traceLabel}, line ${lines.length}: the spec ${applied.allowed ? "allows" : "refuses"} it, the driver ${answer.outcome} it\n${lines.map(stringifyWire).join("\n")}`;
  }
  states.set(key, applied.after);
  if (Object.hasOwn(answer, "out")) {
    if (!found.outputShape) return `${traceLabel}, line ${lines.length}: this spec does not emit effects\n${lines.map(stringifyWire).join("\n")}`;
    if (canonical(answer.out, found.outputShape) !== canonical(applied.out, found.outputShape)) {
      return `${traceLabel}, line ${lines.length}: emitted effects differ from the spec\n${lines.map(stringifyWire).join("\n")}`;
    }
  }
  const filed = Object.hasOwn(answer, "receipts") && receiptProblem(domain, found, applied.event, applied.allowed, answer.receipts);
  if (filed) return `${traceLabel}, line ${lines.length}: ${filed}\n${lines.map(stringifyWire).join("\n")}`;
  const problem = compareObservation(domain, found, applied.after, answer.state);
  if (problem) return `${traceLabel}, line ${lines.length}: ${problem}\n${lines.map(stringifyWire).join("\n")}`;
  return undefined;
}

async function replayExternalTrace(
  program: ReturnType<typeof driver>,
  machine: Machine,
  keys: readonly string[],
  multiEntity: boolean,
  steps: readonly ExternalTraceStep[],
  traceLabel: string,
): Promise<string | undefined> {
  const { domain, found } = machine;
  const resetReq: DriverRequest = multiEntity ? { reset: true, keys: [...keys] } : {};
  const initial = await program.ask(resetReq);
  const lines: Record<string, unknown>[] = [{ state: initial.state }];
  const resetProblem = compareObservation(domain, found, domain.initial, initial.state);
  if (resetProblem) return `${traceLabel}: reset ${resetProblem}`;
  const states = new Map<string, unknown>(keys.map((k) => [k, domain.initial]));
  for (const [key, payload] of steps) {
    const problem = await executeExternalStep(program, machine, states, key, payload, multiEntity, lines, traceLabel);
    if (problem) return problem;
  }
  return undefined;
}

async function shrinkExternalTrace(
  program: ReturnType<typeof driver>,
  machine: Machine,
  keys: readonly string[],
  multiEntity: boolean,
  steps: readonly ExternalTraceStep[],
  initialWhy: string,
): Promise<{ trace: ExternalTraceStep[]; why: string }> {
  let shrunk = [...steps];
  let why = initialWhy;
  for (let i = shrunk.length - 1; i >= 0; i--) {
    const candidate = shrunk.toSpliced(i, 1);
    const nextWhy = await replayExternalTrace(program, machine, keys, multiEntity, candidate, "trace shrink");
    if (nextWhy) {
      shrunk = candidate;
      why = nextWhy;
    }
  }
  return { trace: shrunk, why };
}

function malformedProbesFor(found: Found<any>, domain: Oracle<any, any>): unknown[] {
  const probes: unknown[] = [null, "not-an-event", { type: "__vibestack_invalid_event__" }];
  const seenTypes = new Set<string>();
  for (const rawSample of found.events) {
    const sample = rawSample as Record<string, unknown> | undefined;
    if (!sample || typeof sample !== "object") continue;
    const type = String(sample.type ?? "");
    if (seenTypes.has(type) || seenTypes.size >= 4) continue;
    seenTypes.add(type);
    const { by: _by, ...event } = sample;
    const fields = Object.keys(event).filter((k) => k !== "type");
    if (!fields.length) continue;
    const field = fields[0]!;
    const missing = { ...event };
    delete missing[field];
    if (domain.parseEvent(missing) === undefined) probes.push(missing);
    const wrongType = { ...event, [field]: typeof event[field] === "number" ? "__vibestack_bad_int__" : 1.5 };
    if (domain.parseEvent(wrongType) === undefined) probes.push(wrongType);
  }
  return probes;
}

async function drive(
  root: string,
  machine: Machine,
  cfg: ResolvedDriverConfig,
  wrote: Map<string, string>,
  mode: TestProfile,
): Promise<string | undefined> {
  const cwd = resolveDriverCwd(root, cfg);
  const cargo = await resolveDirectCargoCommand(cfg.command, cwd);
  const command = resolveDirectPythonCommand(cargo ?? cfg.command, cwd);
  return runDriver(root, machine.model.name, command, cwd, (child) =>
    compareDriver(root, machine, cfg, wrote, mode, driver(child, cfg)));
}

async function compareDriver(
  root: string,
  machine: Machine,
  cfg: ResolvedDriverConfig,
  wrote: Map<string, string>,
  mode: TestProfile,
  program: ReturnType<typeof driver>,
): Promise<string | undefined> {
  const { domain, model, found } = machine;
  const keys = cfg.keys && cfg.keys.length > 0 ? cfg.keys : ["a"];
  const multiEntity = Boolean(cfg.keys && cfg.keys.length > 0);
  const resetReq: DriverRequest = multiEntity ? { reset: true, keys: [...keys] } : {};
  const plan = planModel(domain, found.events, found.shape, {
    strategy: "transitions",
    includeRefusals: false,
    transitions: found.transitions,
    hasOutput: !!found.outputShape,
    seedTraces: [...found.journeys.map((j) => j.events), ...found.traces],
  });
  const orderedTraces = new Map<string, readonly Sent<any>[]>();
  for (const trace of [...plan.paths.map((p) => p.events), ...found.traces]) {
    orderedTraces.set(canonical(trace, "scalar"), trace);
  }
  const requests = found.events.map(({ by, ...event }: any): Line => model.sender ? { event, by } : { event });
  const MAX_INLINE_REFUSALS = 64;
  const emittedRefusedTypes = new Set<string>();
  const emittedModeRefusals = new Set<string>();
  const transitionNames = [...new Set(found.events.map((e: any) => String(e?.type ?? "")))].sort(compareText);
  const eventsByType = new Map<string, Line[]>();
  for (const req of requests) {
    const type = String((req.event as { type?: unknown })?.type ?? "");
    const list = eventsByType.get(type);
    if (list) list.push(req);
    else eventsByType.set(type, [req]);
  }
  const modeCache = new WeakMap<object, string>();
  const modeKeyOf = (state: unknown) => {
    if (state !== null && typeof state === "object") {
      const cached = modeCache.get(state);
      if (cached !== undefined) return cached;
      const computed = transitionNames.map((name) =>
        (eventsByType.get(name) ?? []).some((req) => domain.enabled(state, req.event, req.by)) ? "1" : "0").join("");
      modeCache.set(state, computed);
      return computed;
    }
    return transitionNames.map((name) =>
      (eventsByType.get(name) ?? []).some((req) => domain.enabled(state, req.event, req.by)) ? "1" : "0").join("");
  };
  let totalRefusals = 0;
  let refusalOffset = 0;
  const savedDirRel = `${COUNTEREXAMPLES}/${model.name}`;
  const savedDirAbs = path.join(root, savedDirRel);
  const { seed } = profile(mode);
  const meta = { sawOutcome: false };

  const persistShrunk = async (executed: ExternalTraceStep[], rawWhy: string, label: string): Promise<string> => {
    const { trace: shrunk, why } = await shrinkExternalTrace(program, machine, keys, multiEntity, executed, rawWhy);
    const traceHash = createHash("sha256").update(stringifyWire(shrunk)).digest("hex").slice(0, 12);
    const relFile = `${savedDirRel}/${traceHash}.json`;
    const absFile = path.join(root, relFile);
    const payload = `${JSON.stringify({ origin: label, seed, trace: shrunk }, bigintReplacer, 2)}\n`;
    fs.mkdirSync(savedDirAbs, { recursive: true });
    fs.writeFileSync(absFile, payload);
    wrote.set(absFile, payload);
    return `trace ${label}, shrunk to ${shrunk.length} events: ${why}\nSeed: ${seed}\nSaved as ${relFile}, which is replayed first from now on.`;
  };

  try {
    if (fs.existsSync(savedDirAbs)) {
      const savedFiles = fs.readdirSync(savedDirAbs).filter((f) => f.endsWith(".json")).sort();
      for (const file of savedFiles) {
        const savedPath = path.join(savedDirAbs, file);
        const parsed = JSON.parse(fs.readFileSync(savedPath, "utf8")) as { trace?: ExternalTraceStep[] };
        if (!Array.isArray(parsed.trace)) continue;
        const problem = await replayExternalTrace(program, machine, keys, multiEntity, parsed.trace, `trace ${savedDirRel}/${file}`);
        if (problem) return problem;
      }
    }

    for (const [n, events] of [...orderedTraces.values()].entries()) {
      const traceLabel = `trace ${n + 1}`;
      const initial = await program.ask(resetReq);
      const lines: Record<string, unknown>[] = [{ state: initial.state }];
      const resetProblem = compareObservation(domain, found, domain.initial, initial.state);
      if (resetProblem) return await persistShrunk([], `${traceLabel}: reset ${resetProblem}`, String(n + 1));
      const states = new Map<string, unknown>(keys.map((k) => [k, domain.initial]));
      const executed: ExternalTraceStep[] = [];
      const activeKey = (idx: number) => keys[idx % keys.length];

      const sendAndRecord = async (key: string, payload: Record<string, unknown>): Promise<string | undefined> => {
        executed.push([key, payload]);
        const problem = await executeExternalStep(program, machine, states, key, payload, multiEntity, lines, traceLabel, meta);
        if (problem) return await persistShrunk(executed, problem, String(n + 1));
        return undefined;
      };

      const refuse = async (key: string): Promise<string | undefined> => {
        if (!requests.length || totalRefusals >= MAX_INLINE_REFUSALS) return undefined;
        const current = states.get(key)!;
        const modeKey = modeKeyOf(current);
        let sentCount = 0;
        const seenTypes = new Set<string>();
        for (let k = 0; k < requests.length && sentCount < 2 && totalRefusals < MAX_INLINE_REFUSALS; k++) {
          const idx = (refusalOffset + k) % requests.length;
          const line = requests[idx];
          const type = String((line.event as { type?: unknown })?.type ?? "");
          const modePair = `${modeKey}\0${type}`;
          if (seenTypes.has(type) || (emittedRefusedTypes.has(type) && emittedModeRefusals.has(modePair)) || domain.enabled(current, line.event, line.by)) continue;
          seenTypes.add(type);
          emittedRefusedTypes.add(type);
          emittedModeRefusals.add(modePair);
          refusalOffset = (idx + 1) % requests.length;
          sentCount++;
          totalRefusals++;
          const payload = model.sender ? { ...(line.event as Record<string, unknown>), by: line.by } : { ...(line.event as Record<string, unknown>) };
          const problem = await sendAndRecord(key, payload);
          if (problem) return problem;
        }
        return undefined;
      };

      for (let stepIdx = 0; stepIdx < events.length; stepIdx++) {
        const key = multiEntity ? activeKey(stepIdx) : keys[0];
        const refuseProblem = await refuse(key);
        if (refuseProblem) return refuseProblem;
        const sent = events[stepIdx] as Record<string, unknown>;
        const stepProblem = await sendAndRecord(key, sent);
        if (stepProblem) return stepProblem;
      }
      const tailRefuse = await refuse(keys[0]);
      if (tailRefuse) return tailRefuse;
    }

    if (requests.length > 0) {
      const random = seededRandom(seed);
      const walkCount = mode === "nightly" ? 50 : 10;
      const walkSteps = mode === "nightly" ? 30 : 20;
      const objAllowed = new WeakMap<object, Line[]>();
      const primAllowed = new Map<unknown, Line[]>();
      const enabledForState = (state: unknown): Line[] => {
        const isObj = state !== null && typeof state === "object";
        let list = isObj ? objAllowed.get(state as object) : primAllowed.get(state);
        if (!list) {
          list = requests.filter((req) => domain.enabled(state, req.event, req.by));
          if (isObj) objAllowed.set(state as object, list);
          else primAllowed.set(state, list);
        }
        return list;
      };
      for (let w = 0; w < walkCount; w += 1) {
        const walkLabel = `walk ${w + 1} of seed ${seed}`;
        const initial = await program.ask(resetReq);
        const lines: Record<string, unknown>[] = [{ state: initial.state }];
        const resetProblem = compareObservation(domain, found, domain.initial, initial.state);
        if (resetProblem) return await persistShrunk([], `trace ${walkLabel}: reset ${resetProblem}`, `walk-${w + 1}`);
        const states = new Map<string, unknown>(keys.map((k) => [k, domain.initial]));
        const executed: ExternalTraceStep[] = [];
        for (let stepIdx = 0; stepIdx < walkSteps; stepIdx += 1) {
          const key = keys[Math.floor(random() * keys.length)]!;
          const current = states.get(key) ?? domain.initial;
          const allowed = enabledForState(current);
          const pool = allowed.length > 0 && random() < 0.75 ? allowed : requests;
          const picked = pool[Math.floor(random() * pool.length)]!;
          const payload = model.sender ? { ...(picked.event as Record<string, unknown>), by: picked.by } : { ...(picked.event as Record<string, unknown>) };
          executed.push([key, payload]);
          const problem = await executeExternalStep(program, machine, states, key, payload, multiEntity, lines, `trace ${walkLabel}`, meta);
          if (problem) return await persistShrunk(executed, problem, `walk-${w + 1}`);
        }
      }
    }

    const shouldProbeRaw = cfg.probeRaw || (meta.sawOutcome && !isProbeRawExplicitlyDisabled(cfg));
    if (shouldProbeRaw) {
      const probes = malformedProbesFor(found, domain);
      const sampleRaw = found.events[0] as Record<string, unknown> | undefined;
      const sampleSender = model.sender ? sampleRaw?.by : undefined;
      const initial = await program.ask(resetReq);
      const lines: Record<string, unknown>[] = [{ state: initial.state }];
      const resetProblem = compareObservation(domain, found, domain.initial, initial.state);
      if (resetProblem) return await persistShrunk([], `trace raw: reset ${resetProblem}`, "raw");
      const states = new Map<string, unknown>(keys.map((k) => [k, domain.initial]));
      const executed: ExternalTraceStep[] = [];
      for (const raw of probes) {
        const payload: Record<string, unknown> = model.sender ? { __raw: raw, by: sampleSender } : { __raw: raw };
        executed.push([keys[0], payload]);
        const problem = await executeExternalStep(program, machine, states, keys[0], payload, multiEntity, lines, "trace raw", meta);
        if (problem) return await persistShrunk(executed, problem, "raw");
      }
      if (model.sender && sampleRaw && domain.parseSender?.("__vibestack_invalid_sender__") === undefined) {
        const { by: _by, ...cleanEvent } = sampleRaw;
        const spoofPayload: Record<string, unknown> = { __raw: cleanEvent, by: "__vibestack_invalid_sender__" };
        executed.push([keys[0], spoofPayload]);
        const problem = await executeExternalStep(program, machine, states, keys[0], spoofPayload, multiEntity, lines, "trace raw", meta);
        if (problem) return await persistShrunk(executed, problem, "raw");
      }
      if (sampleRaw) {
        const { by: _by, ...cleanEvent } = sampleRaw;
        const extraPayload: Record<string, unknown> = {
          __raw: { ...cleanEvent, __vibestack_extra__: "ignored" },
          __extraCleanEvent: cleanEvent,
          ...(model.sender ? { by: sampleSender } : {}),
        };
        executed.push([keys[0], extraPayload]);
        const problem = await executeExternalStep(program, machine, states, keys[0], extraPayload, multiEntity, lines, "trace raw", meta);
        if (problem) return await persistShrunk(executed, problem, "raw");
      }
    }
  } finally { program.end(); }
}

function stripScriptComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
}

const readCargoCrateName = readCargoPackageName;

function normalizeShellModuleName(raw: string): string | undefined {
  if (!raw || raw === "_machine" || raw === "_conformance" || raw === "_emulate" || raw === "prelude" || raw === "self" || raw === "super") {
    return undefined;
  }
  if (raw.endsWith("_kinds") || raw.endsWith("_strategies") || raw.startsWith("test_")) return undefined;
  if (raw.endsWith("_machine")) {
    const base = raw.slice(0, -"_machine".length);
    return base || undefined;
  }
  return raw;
}

function stripSimpleComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
}

function collectPythonShellFiles(root: string): string[] {
  const out: string[] = [];
  if (fs.existsSync(path.join(root, "src"))) {
    out.push(...filesUnder(root, "src").filter((f) => f.endsWith(".py")));
  }
  if (fs.existsSync(path.join(root, "pyproject.toml"))) {
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        if (["gen", "src", "test", "tests", "spec", "emulators", "venv", "__pycache__", "node_modules"].includes(entry.name)) continue;
        if (fs.existsSync(path.join(root, entry.name, "__init__.py"))) {
          out.push(...filesUnder(root, entry.name).filter((f) => f.endsWith(".py")));
        }
      }
    } catch { /* ignore */ }
  }
  return [...new Set(out)].sort();
}

/**
 * The machines whose generated adapter/module the package's `src/` shells (TS/VibeLang `.effect`/`.store` `apply`,
 * Rust `<gen>::<m>` / `<m>_machine`, Python `gen.<m>`, or Solidity `is I<Name>`): a shell that keeps the
 * machine's state itself, which only a driver compares with the spec.
 */
export function shelled(root: string): Set<string> {
  const names = new Set<string>();
  const srcFiles = filesUnder(root, "src");

  for (const file of srcFiles.filter((f) => /\.(?:[mc]?tsx?|vibex?)$/.test(f))) {
    const found = cachedFileData<string[]>(path.join(root, file), "shelled", (bytes) => {
      if (!bytes.includes(".effect.") && !bytes.includes(".store.ts")) return [];
      const text = stripScriptComments(bytes.toString("utf8"));
      const out: string[] = [];
      for (const [, imported, name] of text.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*["'][^"']*\bgen\/(\w+)\.(?:effect\.(?:vibe|ts)|store\.ts)["']/g)) {
        if (imported.split(",").some((part) => /^apply\b/.test(part.trim()))) out.push(name);
      }
      for (const [, alias, name] of text.matchAll(/\bimport\s*\*\s*as\s+(\w+)\s+from\s*["'][^"']*\bgen\/(\w+)\.(?:effect\.(?:vibe|ts)|store\.ts)["']/g)) {
        if (new RegExp(`\\b${alias}\\.apply\\b`).test(text)) out.push(name);
      }
      return out;
    });
    for (const name of found) names.add(name);
  }

  const cargoMembers = discoverCargoWorkspaceMembers(root);
  const rustCandidates = [
    ...srcFiles.filter((f) => f.endsWith(".rs")),
    ...cargoMembers.flatMap((member) => filesUnder(root, `${member}/src`).filter((f) => f.endsWith(".rs"))),
  ];
  const rustFiles = [...new Set(rustCandidates)].filter((f) => !/(?:^|\/)src\/bin\/driver[^/]*(?:\/main)?\.rs$/.test(f)).sort();
  if (rustFiles.length > 0) {
    const genCrate = readCargoCrateName(path.join(root, "gen", "Cargo.toml"));
    const isGenCrate = (crate: string) => crate === "gen" || crate === genCrate || crate.endsWith("_gen");
    for (const file of rustFiles) {
      const code = rustCodeLines(fs.readFileSync(path.join(root, file), "utf8")).join("\n");
      const aliases = new Set<string>();
      for (const { path: [crate, module], name } of rustPaths(code, true)) {
        if (!crate) continue;
        const generated = isGenCrate(crate) || aliases.has(crate);
        if (generated && !module) aliases.add(name);
        const raw = generated ? module : crate.endsWith("_machine") ? crate : undefined;
        if (!raw || raw === "*" || raw.endsWith("_conformance")) continue;
        const norm = normalizeShellModuleName(raw);
        if (norm) names.add(norm);
      }
    }
  }

  for (const file of collectPythonShellFiles(root)) {
    if (/(?:^|\/)(?:tests?\/|test_[^/]+\.py$|[^/]+_test\.py$|driver_[^/]+\.py$)/.test(file)) continue;
    const found = cachedFileData<string[]>(path.join(root, file), "shelled", (bytes) => {
      const raw = bytes.toString("utf8");
      if (!raw.includes("gen")) return [];
      const out: string[] = [];
      for (const { module } of pythonImports(scanPythonLines(raw.split("\n")).code)) {
        const [pkg, item] = module.split(".");
        if (pkg !== "gen" || !item || item === "*" || item.endsWith("_conformance")) continue;
        const norm = normalizeShellModuleName(item);
        if (norm) out.push(norm);
      }
      return [...new Set(out)];
    });
    for (const name of found) names.add(name);
  }

  for (const file of srcFiles.filter((f) => f.endsWith(".sol") && !f.startsWith("src/gen/"))) {
    const found = cachedFileData<string[]>(path.join(root, file), "shelled", (bytes) => {
      const clean = stripSimpleComments(bytes.toString("utf8"));
      const out: string[] = [];
      for (const m of clean.matchAll(/\bcontract\s+[A-Za-z_][A-Za-z0-9_]*\s+is\s+([^{]+)/g)) {
        for (const base of m[1]!.split(",")) {
          const iface = /^\s*I([A-Z][A-Za-z0-9_]*)\b/.exec(base);
          if (iface) {
            const raw = iface[1]!;
            out.push(raw[0]!.toLowerCase() + raw.slice(1));
          }
        }
      }
      return [...new Set(out)];
    });
    for (const name of found) names.add(name);
  }

  return names;
}

/** What `check` writes where a shell has no driver yet: a driver that fails until a person fills it in. */
const stub = (name: string, model: Model) => `// The driver of ${model.source}: how \`pnpm check\` reaches the application to compare it with the spec
// (SPEC.md, "Conformance"). Written by \`spec check\` because src/ keeps the machine's state; fill it in. It imports
// gen/ as types only: the spec is the oracle it is compared with.
import type { Driver } from "../../gen/${name}.conformance.ts";

const todo = (): never => { throw new Error("${DRIVERS}/${name}.ts: fill in reset, dispatch and observe"); };

export const driver: Driver = {
  /** Start from a fresh application: empty storage, nothing created. */
  reset: todo,
  /** Send the event for the entity \`key\` through the application's own entry point: "accepted" or "refused". */
  dispatch: todo,
  /** What the application now holds for \`key\`, read back through its own storage or interface. */
  observe: todo,
};
`;

const pythonStub = (name: string, model: Model) => `# The conformance driver of ${model.source} (SPEC.md, "Conformance").
from __future__ import annotations

from typing import Any
from gen._conformance import Outcome, run_driver


class Driver:
    def reset(self, keys: list[str] | None = None) -> dict[str, Any]:
        _ = keys
        raise NotImplementedError("tests/drivers/${name}.py: fill in reset, dispatch, observe")

    def dispatch(self, key: str, event: dict[str, Any], by: Any = None) -> Outcome:
        _ = (key, event, by)
        raise NotImplementedError("tests/drivers/${name}.py: fill in reset, dispatch, observe")

    def receive(self, key: str, raw: Any, by: Any = None) -> Outcome:
        if not isinstance(raw, dict):
            return "refused"
        return self.dispatch(key, dict(raw), by)

    def observe(self, key: str) -> dict[str, Any]:
        _ = key
        raise NotImplementedError("tests/drivers/${name}.py: fill in reset, dispatch, observe")


if __name__ == "__main__":
    run_driver(Driver())
`;

type DriverVerdict = { summary: string; problem?: never } | { problem: string; summary?: never };

const WORKER_SCRIPT = path.join(import.meta.dirname, `conform-worker${path.extname(import.meta.filename)}`);
const VIBE_SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".spec-cache", ".cache", ".turbo", ".alchemy", ".studio"]);

export function verdictTextWritten(value: string): boolean {
  return value.replace(/[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/gu, "").trim().length > 0;
}

function problemText(text: string): string {
  return verdictTextWritten(text) ? text : "the driver failed without an error message";
}

function readDriverVerdict(stdout: string): DriverVerdict | undefined {
  const terminal = stdout.trimEnd().split("\n").at(-1) ?? "";
  try {
    const value: unknown = JSON.parse(terminal);
    if (!value || typeof value !== "object" || Object.keys(value).length !== 1) return;
    const fields = value as Record<string, unknown>;
    if (Object.hasOwn(fields, "problem") && typeof fields.problem === "string") return { problem: problemText(fields.problem) };
    if (Object.hasOwn(fields, "summary") && typeof fields.summary === "string" && verdictTextWritten(fields.summary)) return { summary: fields.summary };
  } catch { /* no terminal verdict */ }
}

function resolveVibeRegister(root: string): string | undefined {
  try {
    return createRequire(path.join(root, "package.json")).resolve("vibelang/register");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "MODULE_NOT_FOUND") return undefined;
    throw error;
  }
}

function hasVibeFile(dir: string): boolean {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries) {
    if (entry.isFile() && /\.vibex?$/.test(entry.name)) return true;
    if (entry.isDirectory() && !VIBE_SKIP_DIRS.has(entry.name) && hasVibeFile(path.join(dir, entry.name))) return true;
  }
  return false;
}

function packageUsesVibe(root: string): boolean {
  for (const { directory } of workspacePackages(root)) {
    if (hasVibeFile(directory)) return true;
  }
  return false;
}

function driverCompileCacheDir(): string {
  return process.env.NODE_COMPILE_CACHE || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "vibestack", "node-compile-cache");
}

function counterexamplesDigest(root: string, name: string): string {
  const files = filesUnder(root, `${COUNTEREXAMPLES}/${name}`);
  if (!files.length) return "";
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file}\0${fileDigest(path.join(root, file))}\0`);
  return hash.digest("hex");
}

async function driven(root: string, name: string, foundData: Uint8Array, mode: TestProfile, wrote: Map<string, string>, vibeRegister: string | undefined): Promise<DriverVerdict> {
  const saved = `${COUNTEREXAMPLES}/${name}`;
  const before = new Set(filesUnder(root, saved));
  const nodeArgs = [...(vibeRegister ? ["--import", pathToFileURL(vibeRegister).href] : []), WORKER_SCRIPT, name, "-", mode];
  const r = await exec(process.execPath, nodeArgs, root, { ...process.env, NODE_COMPILE_CACHE: driverCompileCacheDir() }, foundData);
  for (const file of filesUnder(root, saved).filter((file) => !before.has(file))) wrote.set(path.join(root, file), fs.readFileSync(path.join(root, file), "utf8"));
  const verdict = r.stopped ? undefined : readDriverVerdict(r.stdout);
  if (verdict && (verdict.problem !== undefined || r.status === 0)) return verdict;
  const reason = r.stopped ?? (r.status !== 0 ? `exited with status ${r.status}` : "invalid or missing terminal verdict");
  return { problem: `${DRIVERS}/${name}.ts did not finish: ${reason}\n${`${r.stdout}${r.stderr}`.trim().split("\n").slice(-40).join("\n")}` };
}

export interface ConformanceOptions {
  moduleName?: string;
  owner?: ResolvedOwnerConfig;
  inputFingerprint?: (kind: "driver", mode: TestProfile) => string | undefined;
}

/**
 * Every driver, configured program and recorded trace of the package `root`. A driver's pass is remembered until what
 * External drivers configured via `vibestack.json` `drivers` or `package.json#scripts["driver:*"]` are cached by input
 * hash when `cache !== false`. A shell with no driver gets one to fill in; what the stage writes is added to `wrote`.
 */
export async function conformance(
  root: string,
  machines: Map<string, Machine>,
  scripts: Record<string, string>,
  remember: Remember,
  wrote: Map<string, string>,
  mode: TestProfile = "normal",
  options?: ConformanceOptions,
): Promise<Reported<"traces">[]> {
  const results: Reported<"traces">[] = [];
  const add = (where: string, machine: Machine | undefined, problem: string | undefined, subject: string) => results.push([!problem, "traces",
    `${where}: ${problem ? /^(?:conformance to|trace|line) /.test(problem) ? "the program departs from the spec" : "the run did not get as far as comparing" : `${subject} agree with ${machine!.model.source}${machine!.found.outputShape ? "; effects checked where out is reported" : ""}`}`,
    problem ? indent(problem) : "", where]);
  const ownerLang = options?.owner?.lang;
  const selected = (name: string) => options?.moduleName === undefined || options.moduleName === name;
  const isPolyglotOwner = Boolean(ownerLang && ownerLang !== "vibelang" && ownerLang !== "ts");
  for (const name of shelled(root)) {
    if (!selected(name)) continue;
    const machine = machines.get(name);
    const model = machine?.model;
    if (!model) continue;
    const hasConfiguredDriver = Boolean(options?.owner?.drivers?.[name]) || (`driver:${name}` in scripts);
    const file = path.join(root, DRIVERS, `${name}.ts`);
    if (hasConfiguredDriver || fs.existsSync(file)) continue;
    if (isPolyglotOwner) {
      if (ownerLang === "python") {
        const pyStubFile = path.join(root, "tests", "drivers", `${name}.py`);
        if (!fs.existsSync(pyStubFile)) {
          fs.mkdirSync(path.dirname(pyStubFile), { recursive: true });
          const text = pythonStub(name, model);
          fs.writeFileSync(pyStubFile, text);
          wrote.set(pyStubFile, text);
        }
      }
      add(`driver ${name}`, machine, `src/ shells ${model.source} without a configured conformance driver: configure drivers.${name} in vibestack.json`, "conformance driver");
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const text = stub(name, model);
      fs.writeFileSync(file, text);
      wrote.set(file, text);
    }
  }
  const drivers = filesUnder(root, DRIVERS).filter((f) => /^test\/drivers\/\w+\.ts$/.test(f) && selected(path.basename(f, ".ts")));
  const inputs = drivers.length ? testInputs(root, mode, "driver") : undefined;
  const runsTools = drivers.length ? packageRunsFormalTools(root, "traces") : false;
  let vibeRegisterResolved = false;
  let cachedVibeRegister: string | undefined;
  const getVibeRegister = () => {
    if (!vibeRegisterResolved) {
      vibeRegisterResolved = true;
      cachedVibeRegister = packageUsesVibe(root) ? resolveVibeRegister(root) : undefined;
    }
    return cachedVibeRegister;
  };
  interface DriverWave {
    inFlight: number;
    afterInputs: string | undefined;
    done: Promise<void>;
    resolve: () => void;
  }
  let activeWave: DriverWave | undefined;
  const driverOutcomes = await Promise.all(drivers.map(async (file) => {
    const name = path.basename(file, ".ts"), machine = machines.get(name);
    if (!machine) return { file, machine: undefined, problem: "no state-machine spec has this name", summary: "" };
    const beforeCe = counterexamplesDigest(root, name);
    let driverWave: DriverWave | undefined;
    const run = async () => {
      if (!activeWave) {
        let resolve!: () => void;
        const done = new Promise<void>((r) => { resolve = r; });
        activeWave = { inFlight: 0, afterInputs: undefined, done, resolve };
      }
      const wave = activeWave;
      driverWave = wave;
      wave.inFlight++;
      let verdict: DriverVerdict;
      try {
        verdict = await driven(root, name, serialize(machine.found), mode, wrote, getVibeRegister());
      } finally {
        wave.inFlight--;
        if (wave.inFlight === 0) {
          try {
            invalidateCheckInputs(root);
            wave.afterInputs = inputs === undefined ? undefined : testInputs(root, mode, "driver", { fresh: true });
          } catch {
            wave.afterInputs = undefined;
          } finally {
            if (activeWave === wave) activeWave = undefined;
            wave.resolve();
          }
        }
      }
      await wave.done;
      return verdict;
    };
    const { problem, summary } = await (inputs === undefined
      ? run()
      : withTracesTools(runsTools, () => remember(
        JSON.stringify(["typed-driver-v2", name, inputs, beforeCe, traceDigest(machine.found)]),
        run,
        (r) => !r.problem && driverWave?.afterInputs === inputs && counterexamplesDigest(root, name) === beforeCe,
      )));
    return { file, machine, problem, summary: summary ?? "" };
  }));
  for (const { file, machine, problem, summary } of driverOutcomes) add(file, machine, problem, summary);
  const dir = path.join(root, TRACES);
  for (const file of fs.existsSync(dir) ? fs.readdirSync(dir).filter((file) => file.endsWith(".jsonl")).sort() : []) {
    const name = file.split(".")[0];
    if (!selected(name)) continue;
    const machine = machines.get(name);
    const rawText = fs.readFileSync(path.join(dir, file), "utf8").trimEnd();
    const lines = rawText ? rawText.split("\n").map((line) => { try { return JSON.parse(line); } catch { return line; } }) : [];
    const off = machine && departure(machine.domain, machine.found, lines);
    add(`${TRACES}/${file}`, machine, machine ? off && `line ${off.line}: ${off.why}` : "no state-machine spec has this name", `${lines.length} recorded lines`);
  }
  const externalDrivers = resolveExternalDrivers(options?.owner?.drivers, scripts).filter(({ specName }) => selected(specName));
  const extRunsTools = externalDrivers.length ? packageRunsFormalTools(root, "traces") : false;
  let activeExtWave: DriverWave | undefined;
  const driverInputs = (fresh: boolean) => options?.inputFingerprint
    ? options.inputFingerprint("driver", mode)
    : testInputs(root, mode, "driver", { fresh });
  const cachedExtInputs = externalDrivers.some((d) => d.config?.cache) ? driverInputs(false) : undefined;
  const extOutcomes = await Promise.all(externalDrivers.map(async ({ specName, label, config }) => {
    const machine = machines.get(specName);
    if (!machine || !config) {
      return {
        label,
        machine,
        problem: "no state-machine spec has this name, or its driver is not a command",
      };
    }
    const beforeCe = counterexamplesDigest(root, specName);
    const extInputs = config.cache ? cachedExtInputs : undefined;
    let driverWave: DriverWave | undefined;
    const runExt = async (): Promise<{ problem?: string }> => {
      if (!activeExtWave) {
        let resolve!: () => void;
        const done = new Promise<void>((r) => { resolve = r; });
        activeExtWave = { inFlight: 0, afterInputs: undefined, done, resolve };
      }
      const wave = activeExtWave;
      driverWave = wave;
      wave.inFlight++;
      let problem: string | undefined;
      try {
        problem = await drive(root, machine, config, wrote, mode).catch((error: Error) => error.message);
      } finally {
        wave.inFlight--;
        if (wave.inFlight === 0) {
          try {
            invalidateCheckInputs(root);
            wave.afterInputs = cachedExtInputs === undefined ? undefined : driverInputs(true);
          } catch {
            wave.afterInputs = undefined;
          } finally {
            if (activeExtWave === wave) activeExtWave = undefined;
            wave.resolve();
          }
        }
      }
      await wave.done;
      return problem ? { problem } : {};
    };
    const outcome = await (config.cache && extInputs !== undefined
      ? withTracesTools(extRunsTools, () => remember(
        JSON.stringify(["ext-driver-v3", specName, config, extInputs, beforeCe, traceDigest(machine.found)]),
        runExt,
        (r) => !r.problem && driverWave?.afterInputs === extInputs && counterexamplesDigest(root, specName) === beforeCe,
      ))
      : runExt());
    return { label, machine, problem: outcome.problem };
  }));
  for (const { label, machine, problem } of extOutcomes) {
    add(label, machine, problem, "simulated states and refused events");
  }
  return results;
}
