// `vibestack remote <command>` and the PATH shims' entry (`exec`). Argument
// parsing and reporting only; the work is in client.ts and the providers.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentDigest, agentFiles } from "./agent.ts";
import { BOAT_TYPES, boatPlan, findKey, jsonValues, type BoatPlan } from "./boat.ts";
import { acquireBox, attachJob, boxJobs, cancelJob, note, projectLayers, runLocal, runRemote, saveTemplateOnce } from "./client.ts";
import {
  cacheDir, EXIT_UNAVAILABLE, findWorktree, loadMachine, readMarker, readState, saveMachine, writeMarker,
  type BoatType, type MachineConfig, type ProviderConfig, type RepoMarker, type Worktree,
} from "./machine.ts";
import { boxRequirements, parseRemoteProject, requirementsFor, route, SHIMMED, type Tool } from "./project.ts";
import { providerFor } from "./provider.ts";
import { destination, shellQuote, sshOptions, sshRun } from "./ssh.ts";
import type { RunRecord } from "./wire.ts";

const HERE = import.meta.dirname;
const shareDir = () => path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "vibestack", "remote");
const binDir = () => process.env.VIBESTACK_BIN_DIR || path.join(os.homedir(), ".local", "bin");

export const USAGE = `usage: vibestack-remote <command>   (or: vibestack remote <command>)

Run builds, tests, model checking and dev servers on remote boxes while your
agents keep running here. pnpm, npx and pnpx in an enabled repository run on
its box; files the command writes come back; ports are forwarded to localhost.

  setup                     install the client and the pnpm/npx/pnpx/vsr shims in ~/.local/bin
  add boat [--max-type T] [--idle-minutes N]
                            use boat.dev sandboxes (installs the CLI and logs in if needed)
  add ssh <host> [--name N] [--user U] [--port P] [--identity FILE]
                            add an always-on box you reach over SSH (Hetzner, exe.dev, any VM)
  enable [--provider NAME] [--box NAME] [--config FILE]
                            run this repository's commands remotely (all its worktrees);
                            --config stores FILE's remote block for branches without one
  disable                   run this repository's commands locally again
  status                    this worktree's box and plan; never starts a sandbox
  stats [--write]           peak memory per command; --write records limits in vibestack.json
  doctor                    check the client, shims, provider and box end to end
  shell                     open a shell in this worktree on its box
  runs                      this worktree's runs on its box: live ones and finished ones not yet collected
  attach [run] [--tail N]   follow a run to its end, files and exit code included (default: the newest
                            live one); --tail N starts from its last N output lines
  cancel [run]              stop a run on the box (default: the newest live one); naming a finished one drops it
                            (in an enabled repository also \`vsr runs\`, \`vsr attach\` and \`vsr cancel\`)
  template                  boat: save this worktree's warmed sandbox as the repository's template
  stop | destroy            boat: stop or delete this worktree's sandbox
  gc [--yes]                boat: delete sandboxes whose local worktree is gone; --yes also
                            deletes "vs ..." sandboxes this machine has no record of
  run -- <command...>       run any command on the box (same as \`vsr <command...>\`)

Set VIBESTACK_REMOTE=off to run one command locally.`;

const option = (args: string[], name: string) => {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const [, value] = args.splice(index, 2);
  if (value === undefined) throw new Error(`${name} needs a value`);
  return value;
};

const GB = 1024 ** 3;
const gb = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;
/** The most of a box one command may ask for; the rest is the box's own processes and page cache. */
const FIT = 0.9;

const planLine = (plan: BoatPlan) => `${plan.plan ?? "unknown plan"}, ${plan.activeSandboxes ?? "?"} of ${plan.maxActiveSandboxes ?? "?"} sandboxes active, ` +
  `${plan.remainingHours === null ? "?" : Math.floor(plan.remainingHours)} h left`;

/** The largest boat type the plan allows, within `maxType`. */
export function largestBoat(available: readonly BoatType[], maxType: BoatType = "xlarge") {
  return BOAT_TYPES.slice(0, BOAT_TYPES.findIndex((t) => t.type === maxType) + 1).filter((t) => available.includes(t.type)).at(-1) ?? null;
}

const providerConfig = (machine: MachineConfig, marker: RepoMarker | null): ProviderConfig => machine.providers[providerFor(machine, marker).name]!;

function requireWorktree(cwd: string): Worktree {
  const worktree = findWorktree(cwd);
  if (!worktree) throw new Error("not inside a git worktree");
  return worktree;
}

// ------------------------------------------------------------- exec (shims)

async function exec(tool: Tool, args: string[], cwd: string): Promise<number> {
  const worktree = findWorktree(cwd);
  const off = /^(?:off|0|false|no)$/.test(process.env.VIBESTACK_REMOTE ?? "") || Boolean(process.env.VIBESTACK_REMOTE_SIDE);
  const local = () => (tool === "vsr" ? runLocal(args, cwd) : runLocal([tool === "pnpx" ? "pnpx" : tool, ...args], cwd));
  if (!worktree || !readMarker(worktree)) return local();
  const layers = projectLayers(worktree);
  const decision = route(tool, args, (script) => requirementsFor(layers, script));
  if (decision.where === "runner") return main([decision.command, ...decision.args], cwd);
  if (off || decision.where === "local") return local();
  return runRemote({ argv: decision.argv, script: decision.script, worktree, cwd, env: process.env });
}

// ------------------------------------------------------------- setup

/** Where the installed client was copied from, recorded by setup in the install dir. */
interface Install { readonly source: string; readonly checkout: string; readonly version: string }

const readInstall = (): Install | null => {
  try { return JSON.parse(fs.readFileSync(path.join(shareDir(), "current", "source.json"), "utf8")) as Install; } catch { return null; }
};

/** What setup copies from `dir`: the agent's files, chosen as agentFiles() chooses them, then the shim. */
const clientFiles = (dir: string) => [
  ...fs.readdirSync(dir).filter((name) => /\.(?:ts|js|sh)$/.test(name) && !name.endsWith(".d.ts") && name !== "shim.sh").sort(), "shim.sh",
].map((name) => path.join(dir, name));

function setup(): number {
  // The installed client reinstalls from the checkout it came from, so `vibestack-remote setup` picks up an updated vibestack.
  const installed = readInstall();
  const source = HERE.startsWith(shareDir()) && installed && fs.existsSync(installed.source) ? installed.source : HERE;
  const files = clientFiles(source);
  const version = agentDigest(files);
  const target = path.join(shareDir(), version);
  fs.mkdirSync(target, { recursive: true });
  if (source !== target) for (const file of files) fs.copyFileSync(file, path.join(target, path.basename(file)));
  fs.writeFileSync(path.join(target, "source.json"), JSON.stringify({ source, checkout: findWorktree(source)?.path ?? source, version } satisfies Install) + "\n");
  const current = path.join(shareDir(), "current");
  fs.rmSync(current, { force: true });
  fs.symlinkSync(target, current);
  const versionCutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  try {
    for (const dirEntry of fs.readdirSync(shareDir(), { withFileTypes: true })) {
      if (dirEntry.name === version || dirEntry.name === "current") continue;
      const oldPath = path.join(shareDir(), dirEntry.name);
      const stat = fs.lstatSync(oldPath, { throwIfNoEntry: false });
      if (stat && stat.mtimeMs < versionCutoff) fs.rmSync(oldPath, { recursive: true, force: true });
    }
  } catch { /* best-effort old version pruning */ }
  const entry = fs.existsSync(path.join(current, "cli.ts")) ? "cli.ts" : "cli.js";
  const shim = fs.readFileSync(path.join(source, "shim.sh"), "utf8")
    .replaceAll("__NODE__", process.execPath)
    .replaceAll("__CLI__", path.join(current, entry));
  fs.mkdirSync(binDir(), { recursive: true });
  const admin = path.join(binDir(), "vibestack-remote");
  if (!fs.existsSync(admin) || fs.readFileSync(admin, "utf8").includes("vibestack remote shim")) fs.writeFileSync(admin, `#!/bin/sh\n# vibestack remote shim: generated by \`vibestack remote setup\`; do not edit.\nnode=${shellQuote([process.execPath])}; [ -x "$node" ] || node=$(command -v node)\nexec "$node" ${shellQuote([path.join(current, entry)])} "$@"\n`, { mode: 0o755 });
  for (const tool of SHIMMED) {
    const file = path.join(binDir(), tool);
    if (fs.existsSync(file) && !fs.readFileSync(file, "utf8").includes("vibestack remote shim")) {
      note(`${file} exists and is not a vibestack shim; leaving it alone`);
      continue;
    }
    fs.writeFileSync(file, shim, { mode: 0o755 });
  }
  const resolved = spawnSync("sh", ["-lc", "command -v pnpm"], { encoding: "utf8" }).stdout.trim();
  console.log(`installed the client from ${source} in ${target}`);
  console.log(`shims: ${SHIMMED.map((tool) => path.join(binDir(), tool)).join(", ")}; manage with ${admin}`);
  if (resolved !== path.join(binDir(), "pnpm")) {
    console.log(`\nnote: \`pnpm\` resolves to ${resolved || "nothing"} in a login shell; put ${binDir()} first on PATH, e.g. at the end of ~/.zshrc and ~/.zprofile:\n  export PATH="${binDir()}:$PATH"`);
  }
  const machine = loadMachine();
  if (!Object.keys(machine.providers).length) console.log("\nnext: `vibestack-remote add boat` (or `add ssh <host>`), then `vibestack-remote enable` in a repository");
  return 0;
}

// ------------------------------------------------------------- providers

function run(command: string, args: string[], options: { shell?: boolean } = {}): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit", shell: options.shell ?? false });
    child.on("error", () => resolve(127));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function add(args: string[]): Promise<number> {
  const kind = args.shift();
  const machine = loadMachine();
  if (kind === "boat") {
    const maxType = option(args, "--max-type") as BoatType | undefined;
    const idle = option(args, "--idle-minutes");
    const name = option(args, "--name") ?? "boat";
    if (spawnSync("boat", ["--version"], { stdio: "ignore" }).status !== 0) {
      console.log("installing the boat CLI from https://boat.dev/install");
      // The installer ends with an interactive onboarding step that fails without a terminal; the CLI is what matters.
      await run("sh", ["-c", "curl -fsSL https://boat.dev/install | sh"]);
      if (spawnSync("boat", ["--version"], { stdio: "ignore" }).status !== 0) { console.error("the boat CLI did not install"); return 1; }
    }
    if (spawnSync("boat", ["limits", "--json"], { stdio: "ignore" }).status !== 0) {
      console.log("logging in to boat.dev in your browser");
      if (await run("boat", ["login"]) !== 0) return 1;
    }
    if (maxType && !BOAT_TYPES.some((t) => t.type === maxType)) throw new Error("--max-type is small, default, large or xlarge");
    const plan = await boatPlan();
    const chosen = BOAT_TYPES.find((t) => t.type === maxType) ?? largestBoat(plan.available);
    const previous = machine.providers[name];
    machine.providers[name] = {
      kind: "boat",
      ...(previous?.kind === "boat" ? previous : {}),
      ...(chosen ? { maxType: chosen.type } : {}),
      ...(idle ? { idleMinutes: Number(idle) } : {}),
    };
    machine.defaultProvider ||= name;
    saveMachine(machine);
    console.log(`provider ${name}: boat.dev sandboxes, one per worktree${chosen ? `, up to ${chosen.type} (${chosen.cpus} vCPU, ${chosen.memoryGb} GB)` : ""}`);
    console.log(`plan: ${planLine(plan)}`);
    return 0;
  }
  if (kind === "ssh") {
    const host = args.shift();
    if (!host) throw new Error("usage: vibestack-remote add ssh <host> [--name N] [--user U] [--port P] [--identity FILE] [--provider NAME]");
    const providerName = option(args, "--provider") ?? "pool";
    const name = option(args, "--name") ?? host.replace(/[^A-Za-z0-9._-]/g, "-");
    const user = option(args, "--user"), port = option(args, "--port"), identityFile = option(args, "--identity");
    const existing = machine.providers[providerName];
    const boxes = existing?.kind === "ssh" ? existing.boxes.filter((box) => box.name !== name) : [];
    boxes.push({ name, host, ...(user ? { user } : {}), ...(port ? { port: Number(port) } : {}), ...(identityFile ? { identityFile: path.resolve(identityFile) } : {}) });
    machine.providers[providerName] = { kind: "ssh", boxes };
    machine.defaultProvider ||= providerName;
    saveMachine(machine);
    const probe = await sshRun({ host, port: port ? Number(port) : null, user: user ?? null, identityFile: identityFile ? path.resolve(identityFile) : null, hostKeyAlias: null, knownHostsFile: null }, "uname -m && nproc && awk '/MemTotal/ {print int($2/1048576)\" GB\"}' /proc/meminfo", { timeoutMs: 30_000 });
    console.log(probe.code === 0 ? `box ${name}: ${probe.stdout.toString().trim().split("\n").join(", ")}` : `box ${name} added, but ssh failed: ${probe.stderr.trim()}`);
    return 0;
  }
  throw new Error("usage: vibestack-remote add boat | add ssh <host>");
}

// ------------------------------------------------------------- repository

function enable(args: string[], cwd: string): number {
  const worktree = requireWorktree(cwd);
  const provider = option(args, "--provider");
  const box = option(args, "--box");
  const config = option(args, "--config");
  const machine = loadMachine();
  const name = provider ?? machine.defaultProvider;
  if (!name || !machine.providers[name]) throw new Error("add a provider first: `vibestack-remote add boat` or `vibestack-remote add ssh <host>`");
  const project = config ? parseRemoteProject((JSON.parse(fs.readFileSync(config, "utf8")) as { remote?: unknown }).remote, `${config}: remote`, "strict") : undefined;
  writeMarker(worktree, { ...readMarker(worktree), provider: name, ...(box ? { box } : {}), ...(project ? { project } : {}) });
  console.log(`enabled: pnpm, npx and pnpx in every worktree of ${path.basename(path.dirname(worktree.commonDir)) || worktree.path} run on ${name}`);
  if (project) console.log(`remote config from ${config} applies to every worktree; a branch's own vibestack.json remote settings win over it`);
  if (spawnSync("sh", ["-lc", "command -v pnpm"], { encoding: "utf8" }).stdout.trim() !== path.join(binDir(), "pnpm")) {
    console.log("note: the shims are not first on PATH yet; run `vibestack-remote setup`");
  }
  return 0;
}

function disable(cwd: string): number {
  const worktree = requireWorktree(cwd);
  writeMarker(worktree, null);
  console.log("disabled: commands in this repository run locally");
  return 0;
}

// ------------------------------------------------------------- reporting

/** `boat` with JSON output, without its self-update. */
const boatSync = (args: readonly string[]) => {
  const out = spawnSync("boat", [...args], { encoding: "utf8", timeout: 30_000, env: { ...process.env, BOAT_NO_UPDATE: "1" } });
  return { code: out.status ?? 1, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
};

/** Never creates, resumes or wakes a box: boat's sandbox comes from local state and `boat info`. */
async function status(cwd: string): Promise<number> {
  const worktree = requireWorktree(cwd);
  const marker = readMarker(worktree);
  console.log(`worktree  ${worktree.path}`);
  console.log(`remote    ${marker ? `enabled (${marker.provider ?? "default provider"})` : "disabled"}`);
  if (!marker) return 0;
  const agentCommand = `node=.vibestack/node/bin/node; d=.vibestack/agent/${agentDigest(agentFiles())}; test -f $d/box.ts && exec $node $d/box.ts status || test -f $d/box.js && exec $node $d/box.js status || echo missing`;
  let out: { code: number; stdout: string; stderr: string };
  if (providerConfig(loadMachine(), marker).kind === "boat") {
    console.log(`plan      ${planLine(await boatPlan())}`);
    const known = readState<{ id: string; type?: BoatType }>("boat", worktree.key);
    if (!known) { console.log("sandbox   no sandbox yet (created on the first command)"); return 0; }
    const info = jsonValues(boatSync(["info", known.id, "--json"]).stdout)[0];
    const state = String(findKey(info, "state") ?? "unknown");
    const active = /running|idle|ready/.test(state);
    const autoStop = active ? findKey(info, "archiveAfter") : undefined;
    console.log(`sandbox   ${known.id} ${String(findKey(info, "type") ?? known.type ?? "")}, ${state}${typeof autoStop === "string" ? `, auto-stops at ${new Date(autoStop).toLocaleTimeString()}` : ""}`);
    if (!active) return 0;
    out = boatSync(["ssh", known.id, agentCommand]);
  } else {
    const { box, provider } = await acquireBox(worktree);
    console.log(`box       ${box.name} via ${provider.name} (${destination(box.ssh)})`);
    const result = await sshRun(box.ssh, agentCommand, { timeoutMs: 30_000 });
    out = { ...result, stdout: result.stdout.toString() };
  }
  // `boat ssh` reports every failure as exit 1, so a missing agent is told apart on stdout.
  if (out.code !== 0 || out.stdout.trim() === "missing") {
    console.log(out.code === 0 ? "agent     not installed yet (runs on the first command)" : `agent     unreachable: ${out.stderr.trim() || out.stdout.trim()}`);
    return 0;
  }
  const info = JSON.parse(out.stdout) as {
    hostname: string; arch: string; cpus: number; load: number[]; capacityBytes: number; availableBytes: number; diskFreeBytes: number;
    runs: { worktree: string; argv: string[]; reservedBytes: number; rssBytes: number; startedAt: number }[];
  };
  console.log(`machine   ${info.hostname} ${info.arch}, ${info.cpus} cpus, load ${info.load.map((l) => l.toFixed(1)).join(" ")}`);
  console.log(`memory    ${gb(info.availableBytes)} free of ${gb(info.capacityBytes)}; disk ${gb(info.diskFreeBytes)} free`);
  console.log(`running   ${info.runs.length ? "" : "nothing"}`);
  for (const r of info.runs) {
    console.log(`  ${gb(r.rssBytes).padStart(8)} of ${gb(r.reservedBytes).padEnd(8)} ${Math.round((Date.now() - r.startedAt) / 1000)}s  ${r.argv.join(" ")}  (${path.basename(r.worktree)})`);
  }
  return 0;
}

function readRuns(): (RunRecord & { repo?: string })[] {
  const file = path.join(cacheDir(), "runs.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
}

const quantile = (values: number[], q: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
};

/**
 * A command's limit in whole GB: the p95 of its sampled RSS peaks plus 30%, at
 * least 1. An oom only says the command needed more than its limit, so it counts
 * as a peak at that limit; a cancelled run says nothing. Never above FIT of the
 * largest box, since a larger limit could never be admitted.
 */
export function suggestLimit(runs: readonly Pick<RunRecord, "outcome" | "peakBytes" | "limitBytes">[], largestBoxBytes: number | null): { gb: number; capped: boolean } | null {
  const completed = runs.filter((r) => r.outcome !== "oom" && r.outcome !== "cancelled" && r.peakBytes > 0).map((r) => r.peakBytes);
  const oomLimit = Math.max(0, ...runs.filter((r) => r.outcome === "oom").map((r) => r.limitBytes));
  if (!completed.length && !oomLimit) return null;
  const wanted = Math.max(1, Math.ceil((Math.max(quantile(completed, 0.95), oomLimit) * 1.3) / GB));
  const cap = largestBoxBytes ? Math.max(1, Math.floor((largestBoxBytes * FIT) / GB)) : Infinity;
  return { gb: Math.min(wanted, cap), capped: wanted > cap };
}

/** The memory of the largest box this repository's provider can supply; for SSH boxes, the largest one a run has seen. */
async function largestBox(worktree: Worktree | null, runs: readonly RunRecord[]): Promise<{ bytes: number; name: string } | null> {
  const config = worktree ? providerConfig(loadMachine(), readMarker(worktree)) : null;
  if (config?.kind === "boat") {
    const top = largestBoat((await boatPlan()).available, config.maxType);
    return top && { bytes: top.memoryGb * GB, name: `boat ${top.type}` };
  }
  const seen = Math.max(0, ...runs.map((r) => r.boxMemoryBytes));
  return seen ? { bytes: seen, name: "the largest box" } : null;
}

async function stats(args: string[], cwd: string): Promise<number> {
  const worktree = findWorktree(cwd);
  const write = args.includes("--write");
  const runs = readRuns().filter((r) => !worktree || r.repo === worktree.repoKey);
  if (!runs.length) { console.log("no remote runs recorded yet"); return 0; }
  const groups = new Map<string, typeof runs>();
  for (const r of runs) {
    const name = r.script ?? r.argv.slice(0, 2).join(" ");
    groups.set(name, [...(groups.get(name) ?? []), r]);
  }
  const largest = await largestBox(worktree && readMarker(worktree) ? worktree : null, runs);
  console.log(`${"command".padEnd(24)} ${"runs".padStart(5)} ${"oom".padStart(4)} ${"p95 peak".padStart(10)} ${"max peak".padStart(10)} ${"limit".padStart(9)} ${"p50 time".padStart(9)}  suggest`);
  const commands: Record<string, { memoryGb: number }> = {};
  let capped = false;
  for (const [name, list] of [...groups].sort()) {
    const peaks = list.filter((r) => r.outcome !== "oom" && r.outcome !== "cancelled").map((r) => r.peakBytes).filter((p) => p > 0);
    const suggestion = suggestLimit(list, largest?.bytes ?? null);
    capped ||= Boolean(suggestion?.capped);
    if (suggestion && list[0]!.script) commands[list[0]!.script] = { memoryGb: suggestion.gb };
    console.log(`${name.slice(0, 24).padEnd(24)} ${String(list.length).padStart(5)} ${String(list.filter((r) => r.outcome === "oom").length).padStart(4)} ${gb(quantile(peaks, 0.95)).padStart(10)} ${gb(Math.max(0, ...peaks)).padStart(10)} ${gb(list.at(-1)!.limitBytes).padStart(9)} ${`${(quantile(list.map((r) => r.durationMs), 0.5) / 1000).toFixed(1)}s`.padStart(9)}  ${suggestion ? `${suggestion.gb} GB${suggestion.capped ? " (capped)" : ""}` : "-"}`);
  }
  if (capped && largest) {
    console.log(`\ncapped at ${Math.floor((largest.bytes * FIT) / GB)} GB, ${FIT * 100}% of ${largest.name} (${gb(largest.bytes)}): a capped command needs a bigger box (a bigger plan) or less memory`);
  }
  if (!Object.keys(commands).length) return 0;
  if (write && worktree) {
    const file = path.join(worktree.path, "vibestack.json");
    const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> : {};
    const remote = (config.remote ?? {}) as Record<string, unknown>;
    const existing = (remote.commands ?? {}) as Record<string, Record<string, unknown>>;
    for (const [name, value] of Object.entries(commands)) existing[name] = { ...existing[name], ...value };
    config.remote = { ...remote, commands: existing };
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
    console.log(`\nwrote remote.commands memory limits to ${file}`);
  } else {
    console.log(`\nfor vibestack.json (or run with --write):\n${JSON.stringify({ remote: { commands } }, null, 2)}`);
  }
  return 0;
}

async function doctor(cwd: string): Promise<number> {
  let failed = 0;
  const check = (ok: boolean, label: string, detail = "") => {
    if (!ok) failed++;
    console.log(`${ok ? "✓" : "✗"} ${label}${detail ? `: ${detail}` : ""}`);
    return ok;
  };
  const resolved = spawnSync("sh", ["-lc", "command -v pnpm"], { encoding: "utf8" }).stdout.trim();
  check(resolved === path.join(binDir(), "pnpm"), "pnpm shim first on PATH", resolved || "not found");
  const install = readInstall();
  const stale = install !== null && fs.existsSync(install.source) && agentDigest(clientFiles(install.source)) !== install.version;
  check(fs.existsSync(path.join(shareDir(), "current")) && !stale, "client installed",
    stale ? `client is older than ${install.checkout}; run vibestack-remote setup` : path.join(shareDir(), "current"));
  const machine = loadMachine();
  if (!check(Object.keys(machine.providers).length > 0, "provider configured", Object.keys(machine.providers).join(", ") || "run `vibestack-remote add boat`")) return 1;
  const worktree = findWorktree(cwd);
  if (!worktree) { console.log("- not in a git worktree; skipping repository checks"); return failed ? 1 : 0; }
  const marker = readMarker(worktree);
  if (!check(Boolean(marker), "repository enabled", marker ? marker.provider ?? machine.defaultProvider : "run `vibestack-remote enable`")) return 1;
  try {
    const raw = fs.existsSync(path.join(worktree.path, "vibestack.json")) ? (JSON.parse(fs.readFileSync(path.join(worktree.path, "vibestack.json"), "utf8")) as { remote?: unknown }).remote : undefined;
    if (raw !== undefined) parseRemoteProject(raw, "vibestack.json: remote", "strict");
  } catch (error) {
    check(false, "vibestack.json remote", (error as Error).message);
  }
  const layers = projectLayers(worktree);
  const needs = requirementsFor(layers, null);
  const largestNeed = boxRequirements(layers);
  check(true, "project requirements", `${gb(needs.memoryBytes)} per run, ${gb(largestNeed.memoryBytes)} for the largest command, include ${needs.include.join(" ")}${needs.envNames.length ? `, env ${needs.envNames.join(" ")}` : ""}`);
  const config = providerConfig(machine, marker);
  if (config.kind === "boat") {
    const plan = await boatPlan();
    check(plan.maxActiveSandboxes !== null, "boat plan", plan.maxActiveSandboxes !== null ? planLine(plan) : "`boat limits` failed; run `boat login`");
    const top = largestBoat(plan.available, config.maxType);
    const fits = top !== null && largestNeed.memoryBytes <= top.memoryGb * GB * FIT;
    check(fits, "largest box", `${top ? `${top.type} (${top.memoryGb} GB)` : "none available"} for a largest need of ${gb(largestNeed.memoryBytes)}${fits ? "" : `; lower remote.commands memoryGb to ${top ? Math.floor(top.memoryGb * FIT) : 0} or move to a bigger boat plan`}`);
  }
  let acquired;
  try { acquired = await acquireBox(worktree); } catch (error) { check(false, "box", (error as Error).message); return 1; }
  const probe = await sshRun(acquired.box.ssh, "uname -m; nproc; .vibestack/node/bin/node -v 2>/dev/null || echo no-node; systemd-run --user --scope --quiet --collect -p MemoryMax=64M -- true 2>/dev/null && echo scoped || echo unscoped; test -f /var/lib/systemd/linger/$(id -un) && echo linger || echo no-linger", { timeoutMs: 30_000 });
  if (!check(probe.code === 0, "ssh to box", probe.code === 0 ? `${acquired.box.name} (${destination(acquired.box.ssh)})` : probe.stderr.trim())) return 1;
  const [arch, cpus, node, scope, linger] = probe.stdout.toString().trim().split("\n");
  check(arch === "x86_64", "box architecture", `${arch} with ${cpus} cpus${arch === "x86_64" ? "" : " (Dafny proofs need x86_64)"}`);
  check(node !== "no-node", "box toolchain", node === "no-node" ? "bootstraps on the first command" : `node ${node}`);
  // The box agent caps runs only when the user manager lingers, since a scope must outlive a dropped ssh session; bootstrap enables linger.
  const limits = linger !== "linger" ? "off (no linger)" : scope === "scoped" ? "systemd user scopes" : "off (no systemd user manager)";
  check(limits === "systemd user scopes" || node === "no-node", "per-run memory limits", node === "no-node" && linger !== "linger" ? `${limits} until the first command bootstraps the box` : limits);
  const token = spawnSync("gh", ["auth", "token"], { encoding: "utf8" });
  console.log(token.status === 0 ? "✓ GitHub token for seeding the box: gh auth token" : "- note: no GitHub token (`gh auth login`); the first sync uploads history over ssh instead");
  return failed ? 1 : 0;
}

async function shell(cwd: string): Promise<number> {
  const worktree = requireWorktree(cwd);
  const { box } = await acquireBox(worktree);
  const rel = path.relative(worktree.path, cwd);
  const command = `cd ${shellQuote([path.join(worktree.path, rel)])} 2>/dev/null || cd ~/vs/${worktree.key} 2>/dev/null; export PATH="$HOME/.vibestack/node/bin:$HOME/.local/bin:$PATH" VIBESTACK_REMOTE_SIDE=1; exec bash -l`;
  return run("ssh", [...sshOptions(box.ssh), "-t", destination(box.ssh), command]);
}

async function boatAction(action: "stop" | "destroy" | "template", cwd: string, args: readonly string[]): Promise<number> {
  const worktree = requireWorktree(cwd);
  const machine = loadMachine();
  const provider = providerFor(machine, readMarker(worktree));
  if (action === "template") {
    const code = await runRemote({ argv: ["true"], script: null, worktree, cwd: worktree.path, env: process.env });
    if (code !== 0) return code;
    const { box } = await acquireBox(worktree);
    // --if-missing: the background save after a repository's first setup.
    const name = args.includes("--if-missing") ? await saveTemplateOnce(provider, box, worktree) : await provider.saveTemplate(box, worktree);
    console.log(name ? `saved template ${name}; new worktrees of this repository start from it` : `${provider.name} boxes stay warm; no template needed`);
    return 0;
  }
  const known = readState<{ id: string }>("boat", worktree.key);
  if (!known) { console.log("this worktree has no sandbox"); return 0; }
  await (action === "stop" ? provider.stop(known.id) : provider.destroy(known.id));
  if (action === "destroy") fs.rmSync(path.join(cacheDir(), "boat", `${worktree.key}.json`), { force: true });
  console.log(`${action === "stop" ? "stopped" : "deleted"} ${known.id}`);
  return 0;
}

/** Local state is removed only once its sandbox is deleted, so a failed delete is retried by the next gc. */
async function gc(args: string[]): Promise<number> {
  const machine = loadMachine();
  const boat = Object.entries(machine.providers).find(([, config]) => config.kind === "boat");
  if (!boat) return 0;
  const provider = providerFor(machine, { provider: boat[0] });
  const dir = path.join(cacheDir(), "boat");
  const states = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((name) => name.endsWith(".json")).flatMap((name) => {
    try { return [{ file: path.join(dir, name), ...(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as { id: string; worktree?: string }) }]; } catch { return []; }
  });
  let failed = 0;
  const destroy = (id: string, what: string) => provider.destroy(id).then(() => { console.log(`deleted ${id} (${what})`); return true; }, (error: unknown) => {
    failed++;
    note(`could not delete ${id}: ${(error as Error).message}`);
    return false;
  });
  for (const state of states) {
    if (state.worktree && fs.existsSync(state.worktree)) continue;
    if (await destroy(state.id, state.worktree ?? "unknown worktree")) fs.rmSync(state.file, { force: true });
  }
  // Sandboxes vibestack named but this machine has no record of: a lost cache, or another machine's.
  const known = new Set(states.map((state) => state.id));
  const orphans = (await provider.list()).filter((box) => box.detail.startsWith("vs ") && !known.has(box.name));
  for (const box of orphans) {
    if (args.includes("--yes")) await destroy(box.name, `${box.detail}, ${box.state}`);
    else console.log(`unrecorded ${box.name} (${box.detail}, ${box.state})`);
  }
  if (orphans.length && !args.includes("--yes")) console.log("these sandboxes match no worktree on this machine; `vibestack-remote gc --yes` deletes them");
  return failed ? 1 : 0;
}

// ------------------------------------------------------------- runs

const age = (since: number) => {
  const minutes = Math.max(0, Math.round((Date.now() - since) / 60_000));
  return minutes < 120 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
};

async function runs(cwd: string): Promise<number> {
  const jobs = await boxJobs(requireWorktree(cwd));
  if (!jobs.length) { console.log("no runs on the box for this worktree"); return 0; }
  console.log(`${"run".padEnd(22)} ${"age".padStart(5)}  ${"state".padEnd(12)} command`);
  for (const job of jobs) {
    const state = job.phase === "finished" ? `exit ${job.exitCode ?? "?"}` : job.phase;
    console.log(`${job.runId.padEnd(22)} ${age(job.startedAt).padStart(5)}  ${state.padEnd(12)} ${job.argv.join(" ")}`);
  }
  return 0;
}

/** The run `id` names, else the newest live run, else (to follow one, never to drop one) the newest finished run. */
async function pickJob(worktree: Worktree, id: string | undefined, orFinished: boolean) {
  const jobs = await boxJobs(worktree);
  const job = id ? jobs.find((candidate) => candidate.runId === id) : jobs.findLast((candidate) => candidate.phase !== "finished") ?? (orFinished ? jobs.at(-1) : undefined);
  if (job) return job;
  if (id) throw new Error(`the box has no run ${id} for this worktree; \`vibestack-remote runs\` lists them`);
  throw new Error(jobs.length ? "no run of this worktree is live; `vibestack-remote cancel <run>` drops a finished one" : "the box has no runs for this worktree");
}

async function attach(args: string[], cwd: string): Promise<number> {
  const worktree = requireWorktree(cwd);
  const tail = option(args, "--tail");
  if (tail !== undefined && !/^\d+$/.test(tail)) throw new Error("--tail takes a number of lines");
  return attachJob(worktree, await pickJob(worktree, args[0], true), tail === undefined ? undefined : Number(tail));
}

async function cancel(args: string[], cwd: string): Promise<number> {
  const worktree = requireWorktree(cwd);
  const job = await pickJob(worktree, args[0], false);
  const stopped = await cancelJob(worktree, job.runId);
  console.log(stopped ? `${job.phase === "finished" ? "dropped" : "stopping"} ${job.runId} (${job.argv.join(" ")})` : `${job.runId} had already ended`);
  return 0;
}

// ------------------------------------------------------------- main

export async function main(argv: readonly string[], cwd = process.cwd()): Promise<number> {
  const args = [...argv];
  const command = args.shift();
  try {
    switch (command) {
      case "exec": {
        const tool = args.shift() as Tool;
        if (!SHIMMED.includes(tool)) throw new Error(`exec takes one of ${SHIMMED.join(", ")}`);
        return await exec(tool, args, cwd);
      }
      case "run": return await exec("vsr", args[0] === "--" ? args.slice(1) : args, cwd);
      case "setup": return setup();
      case "add": return await add(args);
      case "enable": return enable(args, cwd);
      case "disable": return disable(cwd);
      case "status": return await status(cwd);
      case "stats": return await stats(args, cwd);
      case "doctor": return await doctor(cwd);
      case "shell": return await shell(cwd);
      case "runs": return await runs(cwd);
      case "attach": return await attach(args, cwd);
      case "cancel": return await cancel(args, cwd);
      case "stop": case "destroy": case "template": return await boatAction(command, cwd, args);
      case "gc": return await gc(args);
      case undefined: case "help": case "--help": case "-h": console.log(USAGE); return 0;
      default: console.error(USAGE); return 2;
    }
  } catch (error) {
    note((error as Error).message);
    return command === "exec" || command === "run" ? EXIT_UNAVAILABLE : 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error: unknown) => {
    process.stderr.write(`${(error as Error).stack}\n`);
    process.exitCode = 1;
  });
}
