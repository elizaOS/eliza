// `vibestack remote <command>` and the PATH shims' entry (`exec`). Argument
// parsing and reporting only; the work is in client.ts and the providers.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BoatPlan } from "./boat.ts";
import type { NoBox } from "./client.ts";
import { BOAT_ON } from "./job.ts";
import { shellQuote, type BoxStatus } from "./ssh.ts";
import {
  BOAT_TYPES, cacheDir, EXIT_UNAVAILABLE, findWorktree, loadMachine, readMarker, readProjectLayers, readState, remoteOff, runLocal, saveMachine, withLocalLock, writeMarker, writeState,
  type BoatType, type MachineConfig, type ProviderConfig, type RepoMarker, type Worktree,
} from "./machine.ts";
import { BOX_SHARE, boxRequirements, parseRemoteProject, requirementsFor, route, SHIMMED, type Tool } from "./project.ts";
import type { RunRecord } from "./wire.ts";

const dim = (text: string) => (process.stderr.isTTY ? `\u001b[2m${text}\u001b[0m` : text);
const note = (text: string): void => { process.stderr.write(dim(`[remote] ${text}`) + "\n"); };
function probePnpmInLoginShell(): string {
  const loginShell = process.env.SHELL?.trim() || "sh";
  const primary = spawnSync(loginShell, ["-lc", "command -v pnpm"], { encoding: "utf8" });
  if (primary.status === 0 && primary.stdout.trim()) return primary.stdout.trim();
  if (loginShell !== "sh") {
    const fallback = spawnSync("sh", ["-lc", "command -v pnpm"], { encoding: "utf8" });
    if (fallback.status === 0) return fallback.stdout.trim();
  }
  return "";
}

const HERE = import.meta.dirname;
const shareDir = () => path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "vibestack", "remote");
const binDir = () => process.env.VIBESTACK_BIN_DIR || path.join(os.homedir(), ".local", "bin");

export const USAGE = `usage: vibestack-remote <command>   (or: vibestack remote <command>)

Run builds, tests, model checking and dev servers on remote boxes while your
agents keep running here. pnpm, npx and pnpx in an enabled repository run on
its box; files the command writes come back; ports are forwarded to localhost.

  setup                     install the client and the pnpm/npx/pnpx/vsr shims in ~/.local/bin
  add boat [--max-type T] [--idle-minutes N] [--name N]
                            use boat.dev sandboxes (installs the CLI and logs in if needed)
  add ssh <host> [--name N] [--user U] [--port P] [--identity FILE] [--provider NAME]
                            add an always-on box you reach over SSH (Hetzner, exe.dev, any VM)
  enable [--provider NAME] [--box NAME] [--config FILE]
                            run this repository's commands remotely (all its worktrees);
                            --config stores FILE's remote block for branches without one
  disable                   run this repository's commands locally again
  status                    this worktree's box, plan and image; never starts a sandbox
  stats [--write]           peak memory per command; --write records limits in vibestack.json
  doctor                    check the client, shims, provider and box end to end
  shell                     open a shell in this worktree on its box
  runs                      this worktree's runs on its box: live ones and finished ones not yet collected;
                            never starts or resumes a sandbox
  attach [run] [--tail N]   follow a run to its end, files and exit code included (default: the newest
                            live one); --tail N starts from its last N output lines; resumes a stopped sandbox
  cancel [run]              stop a run on the box (default: the newest live one); naming a finished one drops it;
                            never starts or resumes a sandbox
  pull [glob...]            bring back the files a run left on the box (remote.lazyOutputs, by default
                            gen/traces): all of them, or the ones the globs match, relative to the current
                            directory; resumes a stopped sandbox
                            (also \`vsr status\`, \`vsr runs\`, \`vsr attach\`, \`vsr cancel\` and \`vsr pull\`;
                            \`vsr <command...>\` runs any other command on this worktree's box)
  template --refresh        boat: save this worktree's sandbox as the repository's image now. New sandboxes
                            start from the image; it is saved by itself after a green run when it is behind
  stop | destroy            boat: stop or delete this worktree's sandbox
  gc [--yes] [--stopped]    boat: delete sandboxes whose local worktree is gone and "vs ..." sandboxes
                            stopped over deleteStoppedAfterHours (168; also every 6 hours after a command);
                            --stopped only those; --yes also "vs ..." sandboxes this machine has no record of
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
const FIT = BOX_SHARE;

const planLine = (plan: BoatPlan) => `${plan.plan ?? "unknown plan"}, ${plan.activeSandboxes ?? "?"} of ${plan.maxActiveSandboxes ?? "?"} sandboxes active, ` +
  `${plan.remainingHours === null ? "?" : Math.floor(plan.remainingHours)} h left`;

/** The largest boat type the plan allows, within `maxType`. */
export function largestBoat(available: readonly BoatType[], maxType: BoatType = "xlarge") {
  return BOAT_TYPES.slice(0, BOAT_TYPES.findIndex((t) => t.type === maxType) + 1).filter((t) => available.includes(t.type)).at(-1) ?? null;
}

async function providerConfig(machine: MachineConfig, marker: RepoMarker | null): Promise<ProviderConfig> {
  const { providerFor } = await import("./provider.ts");
  return machine.providers[providerFor(machine, marker).name]!;
}

function requireWorktree(cwd: string): Worktree {
  const worktree = findWorktree(cwd);
  if (!worktree) throw new Error("not inside a git worktree");
  return worktree;
}

// ------------------------------------------------------------- exec (shims)

const NEEDS_PROJECT = new Error("needs-project");

async function exec(tool: Tool, args: string[], cwd: string): Promise<number> {
  const off = remoteOff();
  const local = () => (tool === "vsr" ? runLocal(args, cwd) : runLocal([tool === "pnpx" ? "pnpx" : tool, ...args], cwd));
  let builtin: ReturnType<typeof route> | null = null;
  try {
    builtin = route(tool, args, () => { throw NEEDS_PROJECT; });
  } catch (error) {
    if (error !== NEEDS_PROJECT) throw error;
  }
  if (builtin?.where === "runner") return main([builtin.command, ...builtin.args], cwd);
  if (builtin?.where === "local" || off) return local();
  const common = process.env.VIBESTACK_REMOTE_COMMON;
  if (common && !readMarker({ commonDir: common })) return local();
  const worktree = findWorktree(cwd);
  if (!worktree || !readMarker(worktree)) return local();
  const layers = readProjectLayers(worktree);
  const decision = builtin ?? route(tool, args, (script) => requirementsFor(layers, script));
  if (decision.where === "runner") return main([decision.command, ...decision.args], cwd);
  if (off || decision.where === "local") return local();
  const { runRemote } = await import("./client.ts");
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

const SHELL_BLOCK_START = "# >>> vibestack remote >>>";
const SHELL_BLOCK_END = "# <<< vibestack remote <<<";

/**
 * `text` (a shell startup file) with the block that sends pnpm, npx, pnpx and vsr to the shims in `bin`: as functions,
 * which a command that puts another Node's bin first on PATH (`nvm use`, `export PATH=...`) cannot pass by. Outside
 * an enabled repository a shim runs the next program of its name on PATH, so nothing else changes. Replaces an
 * earlier block, so running it again changes nothing.
 */
/** `text` with `block`, which starts with `start` and ends with `end`, in place of the one it holds, or after it. */
function withBlock(text: string, start: string, end: string, block: string): string {
  const at = text.indexOf(start);
  const until = text.indexOf(end, at);
  if (at >= 0 && until > at) return text.slice(0, at) + block + text.slice(until + end.length);
  return `${text}${text && !text.endsWith("\n") ? "\n" : ""}${block}\n`;
}

export function withShellBlock(text: string, bin: string): string {
  const quoted = shellQuote([bin]);
  return withBlock(text, SHELL_BLOCK_START, SHELL_BLOCK_END, [
    SHELL_BLOCK_START,
    `__vs_bin=${quoted}`,
    `case ":$PATH:" in *":$__vs_bin:"*) ;; *) PATH="$__vs_bin:$PATH"; export PATH ;; esac`,
    `unset __vs_bin`,
    ...SHIMMED.map((tool) => `${tool}() { if [ -x ${quoted}/${tool} ]; then ${quoted}/${tool} "$@"; else command ${tool} "$@"; fi; }`),
    SHELL_BLOCK_END,
  ].join("\n"));
}

const AGENT_BLOCK_START = "<!-- >>> vibestack remote >>> -->";
const AGENT_BLOCK_END = "<!-- <<< vibestack remote <<< -->";
/** What every agent on this machine is told, in its own global instructions, about repositories whose commands run on boxes. */
export const AGENT_GUIDANCE = `${AGENT_BLOCK_START}
## Remote boxes (vibestack-remote)

Where \`vibestack-remote status\` says \`enabled\`, \`pnpm\`/\`npx\`/\`pnpx\`/\`vsr\` run builds, tests and proofs on a box; this machine cannot take them.
- Never set \`VIBESTACK_REMOTE=off\`, drop \`~/.local/bin\` from PATH or call pnpm by path for them, nor tell other agents to.
- Exit 75 after \`[remote] detached\`: rerun the same command until it returns its own code. After \`no box available\`: retry once, then report.
- \`[remote] … failed\`, \`out of memory\`, \`timed out\` name the config to fix: report them. A slow first run is a box starting.
- \`vsr status|runs|attach|cancel|pull\`; dev servers print \`[remote] http://localhost:PORT\`.
${AGENT_BLOCK_END}`;

export const withAgentBlock = (text: string): string => withBlock(text, AGENT_BLOCK_START, AGENT_BLOCK_END, AGENT_GUIDANCE);

/** The global instruction file each agent installed here reads: Claude Code's, Codex's (its override when it has one) and Gemini's, which Antigravity shares. */
function agentInstructions(): string[] {
  const home = os.homedir();
  const codex = process.env.CODEX_HOME || path.join(home, ".codex");
  return [
    path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "CLAUDE.md"),
    path.join(codex, fs.existsSync(path.join(codex, "AGENTS.override.md")) ? "AGENTS.override.md" : "AGENTS.md"),
    path.join(home, ".gemini", "GEMINI.md"),
  ].filter((file) => fs.existsSync(path.dirname(file)));
}

/** Writes the guidance into each agent's global instructions; says which it changed, and leaves any it cannot write as they are. */
function routeAgents(): string[] {
  return agentInstructions().filter((file) => {
    try {
      const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      const after = withAgentBlock(before);
      if (after !== before) fs.writeFileSync(file, after);
      return after !== before;
    } catch (error) {
      console.log(`note: could not tell agents through ${file}: ${(error as Error).message}`);
      return false;
    }
  });
}

/** Writes the shim block into zsh's file for every shell and bash's login file; says which it changed. */
function routeShells(): string[] {
  const home = os.homedir();
  const files = [path.join(home, ".zshenv"), path.join(home, fs.existsSync(path.join(home, ".bash_profile")) ? ".bash_profile" : ".profile")];
  return files.filter((file) => {
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const after = withShellBlock(before, binDir());
    if (after !== before) fs.writeFileSync(file, after);
    return after !== before;
  });
}

async function setup(): Promise<number> {
  const { agentDigest } = await import("./agent.ts");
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
  const nextCurrent = `${current}.next.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    fs.symlinkSync(target, nextCurrent);
    fs.renameSync(nextCurrent, current);
  } catch (error) {
    fs.rmSync(nextCurrent, { force: true });
    throw error;
  }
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
  const routed = routeShells();
  if (routed.length) console.log(`pnpm, npx, pnpx and vsr now reach the shims in every shell: ${routed.map((file) => file.replace(os.homedir(), "~")).join(", ")}`);
  const told = routeAgents();
  if (told.length) console.log(`agents learn how to use the boxes from: ${told.map((file) => file.replace(os.homedir(), "~")).join(", ")}`);
  const resolved = probePnpmInLoginShell();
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

export function idleMinutesOf(raw: string): number | undefined {
  if (!/^\d+$/.test(raw.trim())) return undefined;
  const minutes = Number(raw.trim());
  return Number.isSafeInteger(minutes) ? minutes : undefined;
}

export function sshPortOf(raw: string): number | undefined {
  if (!/^\d+$/.test(raw.trim())) return undefined;
  const port = Number(raw.trim());
  return port >= 1 && port <= 65535 ? port : undefined;
}

async function add(args: string[]): Promise<number> {
  const kind = args.shift();
  if (kind === "boat") {
    const { boatPlan } = await import("./boat.ts");
    const maxType = option(args, "--max-type") as BoatType | undefined;
    const idle = option(args, "--idle-minutes");
    const idleMinutes = idle === undefined ? undefined : idleMinutesOf(idle);
    if (idle !== undefined && idleMinutes === undefined) throw new Error("--idle-minutes takes a whole number of minutes");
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
    await withLocalLock("machine-config", () => {
      const machine = loadMachine();
      const previous = machine.providers[name];
      machine.providers[name] = {
        kind: "boat",
        ...(previous?.kind === "boat" ? previous : {}),
        ...(chosen ? { maxType: chosen.type } : {}),
        ...(idleMinutes === undefined ? {} : { idleMinutes }),
      };
      machine.defaultProvider ||= name;
      saveMachine(machine);
    });
    console.log(`provider ${name}: boat.dev sandboxes, one per worktree${chosen ? `, up to ${chosen.type} (${chosen.cpus} vCPU, ${chosen.memoryGb} GB)` : ""}`);
    console.log(`plan: ${planLine(plan)}`);
    return 0;
  }
  if (kind === "ssh") {
    const { sshRun } = await import("./ssh.ts");
    const host = args.shift();
    if (!host) throw new Error("usage: vibestack-remote add ssh <host> [--name N] [--user U] [--port P] [--identity FILE] [--provider NAME]");
    const providerName = option(args, "--provider") ?? "pool";
    const name = option(args, "--name") ?? host.replace(/[^A-Za-z0-9._-]/g, "-");
    const user = option(args, "--user"), port = option(args, "--port"), identityFile = option(args, "--identity");
    const sshPort = port === undefined ? undefined : sshPortOf(port);
    if (port !== undefined && sshPort === undefined) throw new Error("--port takes a port number, 1 to 65535");
    await withLocalLock("machine-config", () => {
      const machine = loadMachine();
      const existing = machine.providers[providerName];
      const boxes = existing?.kind === "ssh" ? existing.boxes.filter((box) => box.name !== name) : [];
      boxes.push({ name, host, ...(user ? { user } : {}), ...(sshPort === undefined ? {} : { port: sshPort }), ...(identityFile ? { identityFile: path.resolve(identityFile) } : {}) });
      machine.providers[providerName] = { kind: "ssh", boxes };
      machine.defaultProvider ||= providerName;
      saveMachine(machine);
    });
    const probe = await sshRun({ host, port: sshPort ?? null, user: user ?? null, identityFile: identityFile ? path.resolve(identityFile) : null, hostKeyAlias: null, knownHostsFile: null }, "uname -m && nproc && awk '/MemTotal/ {print int($2/1048576)\" GB\"}' /proc/meminfo", { timeoutMs: 30_000 });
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
  if (probePnpmInLoginShell() !== path.join(binDir(), "pnpm")) {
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
  const [{ agentDigest, agentFiles }, { boatPlan, findKey, jsonValues }, { acquireBox }, { destination, sshRun }] = await Promise.all([
    import("./agent.ts"),
    import("./boat.ts"),
    import("./client.ts"),
    import("./ssh.ts"),
  ]);
  const agentCommand = `node=.vibestack/node/bin/node; d=.vibestack/agent/${agentDigest(agentFiles())}; test -f $d/box.ts && exec $node $d/box.ts status || test -f $d/box.js && exec $node $d/box.js status || echo missing`;
  let out: { code: number; stdout: string; stderr: string };
  if ((await providerConfig(loadMachine(), marker)).kind === "boat") {
    console.log(`plan      ${planLine(await boatPlan())}`);
    const [{ providerFor }, { describeImage }] = await Promise.all([import("./provider.ts"), import("./image.ts")]);
    const image = describeImage(providerFor(loadMachine(), marker).name, worktree);
    console.log(`image     ${image.line}`);
    if (image.failure) console.log(`          ${image.failure}`);
    const known = readState<{ id: string; type?: BoatType }>("boat", worktree.key);
    if (!known) { console.log("sandbox   no sandbox yet (created on the first command)"); return 0; }
    const info = jsonValues(boatSync(["info", known.id, "--json"]).stdout)[0];
    const state = String(findKey(info, "state") ?? "unknown");
    const active = BOAT_ON.test(state);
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

function completedPeaks(runs: readonly Pick<RunRecord, "outcome" | "peakBytes" | "swapPeakBytes">[]): number[] {
  return runs.filter((r) => r.outcome !== "oom" && r.outcome !== "cancelled")
    .map((r) => r.peakBytes + (r.swapPeakBytes ?? 0)).filter((peak) => peak > 0);
}

/**
 * Pure. The memoryGb to suggest from a command's runs: its p95 peak including swap, plus 30%, capped to fit the largest
 * box. A run killed at its own limit counts as a peak there. A run killed by shared pressure is omitted.
 */
export function suggestLimit(runs: readonly Pick<RunRecord, "outcome" | "peakBytes" | "swapPeakBytes" | "limitBytes" | "oomCause">[], largestBoxBytes: number | null): { gb: number; capped: boolean } | null {
  const completed = completedPeaks(runs);
  const oomLimit = Math.max(0, ...runs.filter((r) => r.outcome === "oom" && r.oomCause !== "slice").map((r) => r.limitBytes));
  if (!completed.length && !oomLimit) return null;
  const wanted = Math.max(1, Math.ceil((Math.max(quantile(completed, 0.95), oomLimit) * 1.3) / GB));
  const cap = largestBoxBytes ? Math.max(1, Math.floor((largestBoxBytes * FIT) / GB)) : Infinity;
  return { gb: Math.min(wanted, cap), capped: wanted > cap };
}

/** The memory of the largest box this repository's provider can supply; for SSH boxes, the largest one a run has seen. */
async function largestBox(worktree: Worktree | null, runs: readonly RunRecord[]): Promise<{ bytes: number; name: string } | null> {
  const config = worktree ? await providerConfig(loadMachine(), readMarker(worktree)) : null;
  if (config?.kind === "boat") {
    const { boatPlan } = await import("./boat.ts");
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
    let group = groups.get(name);
    if (!group) {
      group = [];
      groups.set(name, group);
    }
    group.push(r);
  }
  const largest = await largestBox(worktree && readMarker(worktree) ? worktree : null, runs);
  console.log(`${"command".padEnd(24)} ${"runs".padStart(5)} ${"oom".padStart(4)} ${"p95 peak".padStart(10)} ${"max peak".padStart(10)} ${"limit".padStart(9)} ${"p50 time".padStart(9)}  suggest`);
  const commands: Record<string, { memoryGb: number }> = {};
  let capped = false;
  for (const [name, list] of [...groups].sort()) {
    const peaks = completedPeaks(list);
    const suggestion = suggestLimit(list, largest?.bytes ?? null);
    capped ||= Boolean(suggestion?.capped);
    const script = list.find((r) => r.script)?.script;
    if (suggestion && script) commands[script] = { memoryGb: suggestion.gb };
    console.log(`${name.slice(0, 24).padEnd(24)} ${String(list.length).padStart(5)} ${String(list.filter((r) => r.outcome === "oom").length).padStart(4)} ${gb(quantile(peaks, 0.95)).padStart(10)} ${gb(Math.max(0, ...peaks)).padStart(10)} ${gb(list.at(-1)!.limitBytes).padStart(9)} ${`${(quantile(list.map((r) => r.durationMs), 0.5) / 1000).toFixed(1)}s`.padStart(9)}  ${suggestion ? `${suggestion.gb} GB${suggestion.capped ? " (capped)" : ""}` : "-"}`);
  }
  if (capped && largest) {
    console.log(`\ncapped at ${Math.floor((largest.bytes * FIT) / GB)} GB, ${FIT * 100}% of ${largest.name} (${gb(largest.bytes)}): a capped command reserves the whole box and runs alone on it; past that, run fewer of its tasks at once`);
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

/** Whether the worktree's turbo.json lets CHROME, the browser the box runs page explores in, reach the tasks it starts; true with none or a loose one. */
export function turboPassesChrome(worktree: string): boolean {
  let config: { envMode?: unknown; globalPassThroughEnv?: unknown };
  try { config = JSON.parse(fs.readFileSync(path.join(worktree, "turbo.json"), "utf8")) as typeof config; } catch { return true; }
  return config.envMode === "loose" || (Array.isArray(config.globalPassThroughEnv) && config.globalPassThroughEnv.includes("CHROME"));
}

async function doctor(cwd: string): Promise<number> {
  const [{ agentDigest }, { boatPlan }, { acquireBox }, { destination, sshRun }] = await Promise.all([
    import("./agent.ts"),
    import("./boat.ts"),
    import("./client.ts"),
    import("./ssh.ts"),
  ]);
  let failed = 0;
  const check = (ok: boolean, label: string, detail = "") => {
    if (!ok) failed++;
    console.log(`${ok ? "✓" : "✗"} ${label}${detail ? `: ${detail}` : ""}`);
    return ok;
  };
  const resolved = probePnpmInLoginShell();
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
  const layers = readProjectLayers(worktree);
  const needs = requirementsFor(layers, null);
  const largestNeed = boxRequirements(layers);
  check(true, "project requirements", `${gb(needs.memoryBytes)} per run, ${gb(largestNeed.memoryBytes)} for the largest command, include ${needs.include.join(" ")}${needs.envNames.length ? `, env ${needs.envNames.join(" ")}` : ""}${Object.keys(needs.envValues).length ? `, sets ${Object.keys(needs.envValues).join(" ")}` : ""}`);
  if (!turboPassesChrome(worktree.path)) {
    console.log("- note: turbo.json runs tasks in strict env mode without CHROME in globalPassThroughEnv: a page explore that turbo starts on the box uses Playwright's Chromium, not the box's Chrome; add \"CHROME\" there");
  }
  const config = await providerConfig(machine, marker);
  if (config.kind === "boat") {
    const plan = await boatPlan();
    check(plan.maxActiveSandboxes !== null, "boat plan", plan.maxActiveSandboxes !== null ? planLine(plan) : "`boat limits` failed; run `boat login`");
    const top = largestBoat(plan.available, config.maxType);
    const fits = top !== null && largestNeed.memoryBytes <= top.memoryGb * GB * FIT;
    check(top !== null, "largest box", `${top ? `${top.type} (${top.memoryGb} GB)` : "none available"} for a largest need of ${gb(largestNeed.memoryBytes)}${fits ? "" : `; it runs alone there with ${top ? Math.floor(top.memoryGb * FIT) : 0} GB, its tasks waiting for room`}`);
    const [{ providerFor }, { describeImage }] = await Promise.all([import("./provider.ts"), import("./image.ts")]);
    const image = describeImage(providerFor(machine, marker).name, worktree);
    check(image.failure === null, "image for new sandboxes", image.failure ? `${image.failure}; \`vibestack-remote template --refresh\` saves now. In use: ${image.line}` : image.line);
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
  console.log(token.status === 0 ? "✓ GitHub token for the box's fetches from origin: gh auth token" : "- note: no GitHub token (`gh auth login`): a box cannot fetch a private repository's history from GitHub, and this machine uploads at most 50 MB of it (VSR_UPLOAD_HISTORY=1 for more)");
  return failed ? 1 : 0;
}

async function shell(cwd: string): Promise<number> {
  const [{ acquireBox }, { destination, sshOptions }] = await Promise.all([import("./client.ts"), import("./ssh.ts")]);
  const worktree = requireWorktree(cwd);
  const { box } = await acquireBox(worktree);
  const rel = path.relative(worktree.path, cwd);
  const command = `cd ${shellQuote([path.join(worktree.path, rel)])} 2>/dev/null || cd ~/vs/${worktree.key} 2>/dev/null; export PATH="$HOME/.vibestack/node/bin:$HOME/.local/bin:$PATH" VIBESTACK_REMOTE_SIDE=1; exec bash -l`;
  return run("ssh", [...sshOptions(box.ssh), "-t", destination(box.ssh), command]);
}

async function boatAction(action: "stop" | "destroy" | "template", cwd: string, args: readonly string[]): Promise<number> {
  const [{ providerFor }, { sealBox }, { saveImage }] = await Promise.all([import("./provider.ts"), import("./client.ts"), import("./image.ts")]);
  const worktree = requireWorktree(cwd);
  const machine = loadMachine();
  const provider = providerFor(machine, readMarker(worktree));
  if (action === "template") {
    // --if-stale: the detached save after a green run.
    const saved = await saveImage({ provider, worktree, seal: () => sealBox(worktree), force: !args.includes("--if-stale") });
    if (saved.kind === "busy") console.log(`not saved: ${saved.jobs} run${saved.jobs === 1 ? " is" : "s are"} still writing on the box; save again when ${saved.jobs === 1 ? "it ends" : "they end"}`);
    else if (saved.kind === "fresh") console.log(`image ${saved.image.name} is up to date with this worktree's box`);
    else {
      console.log(`saved image ${saved.image.name} in ${Math.round(saved.snapshotMs / 1000)}s (${saved.image.specResults} spec results, Node ${saved.image.node})${saved.replaced ? `, replacing ${saved.replaced}` : ""}; new worktrees of this repository start from it`);
    }
    return 0;
  }
  const known = readState<{ id: string }>("boat", worktree.key);
  if (!known) { console.log("this worktree has no sandbox"); return 0; }
  await (action === "stop" ? provider.stop(known.id) : provider.destroy(known.id));
  if (action === "destroy") fs.rmSync(path.join(cacheDir(), "boat", `${worktree.key}.json`), { force: true });
  console.log(`${action === "stop" ? "stopped" : "deleted"} ${known.id}`);
  return 0;
}

/** As long as a finished run's result waits on its box for `vsr attach`: a stopped sandbox holds it, and lazy outputs, until then. */
const DELETE_STOPPED_AFTER_HOURS = 7 * 24;

/**
 * Pure. The stopped sandboxes vibestack made that gc deletes: one whose worktree this machine no longer has, and any
 * stopped longer than `afterMs`, another machine's too, when nothing can still collect a result or output from it. A
 * running or idle sandbox is never one: it may hold a run, or a worktree's next command.
 */
export function stoppedToDelete(boxes: readonly BoxStatus[], worktreeOf: (id: string) => string | undefined, exists: (worktree: string) => boolean, now: number, afterMs: number): BoxStatus[] {
  return boxes.filter((box) => {
    if (!box.detail.startsWith("vs ") || !/^stopped$/i.test(box.state)) return false;
    const worktree = worktreeOf(box.name);
    return (worktree !== undefined && !exists(worktree)) || (box.stoppedAt !== undefined && now - box.stoppedAt >= afterMs);
  });
}

/** Local state is removed only once its sandbox is deleted, so a failed delete is retried by the next gc. */
async function gc(args: string[]): Promise<number> {
  const { providerFor } = await import("./provider.ts");
  const machine = loadMachine();
  const boats = Object.entries(machine.providers).filter(([, config]) => config.kind === "boat");
  if (!boats.length) return 0;
  let failed = 0;
  const dir = path.join(cacheDir(), "boat");
  for (const boat of boats) {
    const provider = providerFor(machine, { provider: boat[0] });
    const states = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((name) => name.endsWith(".json")).flatMap((name) => {
      try { return [{ file: path.join(dir, name), ...(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as { id: string; worktree?: string }) }]; } catch { return []; }
    });
    const destroy = (id: string, what: string) => provider.destroy(id).then(() => { console.log(`deleted ${id} (${what})`); return true; }, (error: unknown) => {
      failed++;
      note(`could not delete ${id}: ${(error as Error).message}`);
      return false;
    });
    const listed = await provider.list();
    const config = boat[1].kind === "boat" ? boat[1] : null;
    const afterMs = (config?.deleteStoppedAfterHours ?? DELETE_STOPPED_AFTER_HOURS) * 3_600_000;
    const recorded = new Map(states.map((state) => [state.id, state]));
    const deleted = new Set<string>();
    const deleteStopped = async (box: BoxStatus): Promise<boolean> => {
      const state = recorded.get(box.name);
      const check = async () => {
        try {
          const done = await (provider.destroyIfStopped ?? (async (id: string) => { await provider.destroy(id); return true; }))(box.name);
          if (done) console.log(`deleted ${box.name} (${box.detail}, stopped)`);
          return done;
        } catch (error) {
          failed++;
          note(`could not delete ${box.name}: ${(error as Error).message}`);
          return false;
        }
      };
      if (!state) return check();
      return withLocalLock(`boat-${path.basename(state.file, ".json")}`, async () => {
        if (!(await check())) return false;
        const now = (() => { try { return (JSON.parse(fs.readFileSync(state.file, "utf8")) as { id?: string }).id; } catch { return undefined; } })();
        if (now === box.name) fs.rmSync(state.file, { force: true });
        return true;
      });
    };
    for (const box of stoppedToDelete(listed, (id) => recorded.get(id)?.worktree, (worktree) => fs.existsSync(worktree), Date.now(), afterMs)) {
      if (await deleteStopped(box)) {
        deleted.add(box.name);
        recorded.delete(box.name);
      }
    }
    writeState("sweep", "boat", { at: Date.now() });
    if (args.includes("--stopped")) continue;
    for (const state of states.filter((known) => recorded.has(known.id))) {
      if (state.worktree && fs.existsSync(state.worktree)) continue;
      if (await destroy(state.id, state.worktree ?? "unknown worktree")) fs.rmSync(state.file, { force: true });
    }
    const known = new Set(states.map((state) => state.id));
    const orphans = listed.filter((box) => box.detail.startsWith("vs ") && !known.has(box.name) && !deleted.has(box.name));
    for (const box of orphans) {
      if (args.includes("--yes")) await destroy(box.name, `${box.detail}, ${box.state}`);
      else console.log(`unrecorded ${box.name} (${box.detail}, ${box.state})`);
    }
    if (orphans.length && !args.includes("--yes")) console.log("these sandboxes match no worktree on this machine; `vibestack-remote gc --yes` deletes them");
  }
  return failed ? 1 : 0;
}

// ------------------------------------------------------------- runs

const age = (since: number) => {
  const minutes = Math.max(0, Math.round((Date.now() - since) / 60_000));
  return minutes < 120 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
};

/** The worktree a question about runs on a box is asked in: one of a repository that runs remotely. */
function remoteWorktree(cwd: string): Worktree {
  const worktree = requireWorktree(cwd);
  if (!readMarker(worktree)) throw new Error("remote is not enabled for this repository (`vibestack-remote enable`): nothing of it runs on a box");
  return worktree;
}

/** A worktree with no sandbox, or a stopped one, has nothing running: for a question about what runs, that is the answer, and `say` adds the rest. */
async function answered(ask: () => Promise<number>, say: (why: NoBox["why"]) => string): Promise<number> {
  const { NoBox: Missing } = await import("./client.ts");
  try {
    return await ask();
  } catch (error) {
    if (!(error instanceof Missing)) throw error;
    console.log(`${error.message}${say(error.why)}`);
    return 0;
  }
}

async function runs(cwd: string): Promise<number> {
  const worktree = remoteWorktree(cwd);
  const { boxJobs } = await import("./client.ts");
  return answered(async () => {
    const jobs = await boxJobs(worktree);
    if (!jobs.length) { console.log("no runs on the box for this worktree"); return 0; }
    console.log(`${"run".padEnd(22)} ${"age".padStart(5)}  ${"state".padEnd(12)} command`);
    for (const job of jobs) {
      const state = job.phase === "finished" ? `exit ${job.exitCode ?? "?"}` : job.phase;
      console.log(`${job.runId.padEnd(22)} ${age(job.startedAt).padStart(5)}  ${state.padEnd(12)} ${job.argv.join(" ")}`);
    }
    return 0;
  }, (why) => (why === "stopped" ? " (`vibestack-remote attach` resumes it and collects the newest)" : ""));
}

/** The run `id` names, else the newest live run, else (to follow one, never to drop one) the newest finished run. `resume`: wake a stopped sandbox to look. */
async function pickJob(worktree: Worktree, id: string | undefined, orFinished: boolean, resume: boolean) {
  const { boxJobs } = await import("./client.ts");
  const jobs = await boxJobs(worktree, resume);
  const job = id ? jobs.find((candidate) => candidate.runId === id) : jobs.findLast((candidate) => candidate.phase !== "finished") ?? (orFinished ? jobs.at(-1) : undefined);
  if (job) return job;
  if (id) throw new Error(`the box has no run ${id} for this worktree; \`vibestack-remote runs\` lists them`);
  throw new Error(jobs.length ? "no run of this worktree is live; `vibestack-remote cancel <run>` drops a finished one" : "the box has no runs for this worktree");
}

async function attach(args: string[], cwd: string): Promise<number> {
  const { attachJob } = await import("./client.ts");
  const worktree = remoteWorktree(cwd);
  const tail = option(args, "--tail");
  if (tail !== undefined && !/^\d+$/.test(tail)) throw new Error("--tail takes a number of lines");
  return attachJob(worktree, await pickJob(worktree, args[0], true, true), tail === undefined ? undefined : Number(tail));
}

async function cancel(args: string[], cwd: string): Promise<number> {
  const { cancelJob } = await import("./client.ts");
  const worktree = remoteWorktree(cwd);
  return answered(async () => {
    const job = await pickJob(worktree, args[0], false, false);
    const stopped = await cancelJob(worktree, job.runId);
    console.log(stopped ? `${job.phase === "finished" ? "dropped" : "stopping"} ${job.runId} (${job.argv.join(" ")})` : `${job.runId} had already ended`);
    return 0;
  }, () => "; there is nothing to cancel");
}

/** `vsr pull [glob...]`: the globs are relative to the current directory, as a shell's are. */
async function pull(args: string[], cwd: string): Promise<number> {
  const worktree = remoteWorktree(cwd);
  const bad = args.find((glob) => glob.startsWith("/") || glob.split("/").includes(".."));
  if (bad) throw new Error(`pull takes globs relative to this directory, inside the worktree, not ${bad}`);
  const here = path.relative(fs.realpathSync(worktree.path), fs.realpathSync(cwd)).split(path.sep).join("/");
  const { pullOutputs } = await import("./client.ts");
  return pullOutputs(worktree, here ? args.map((glob) => `${here}/${glob}`) : args);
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
      case "setup": return await setup();
      case "add": return await add(args);
      case "enable": return enable(args, cwd);
      case "disable": return disable(cwd);
      case "status": return await status(cwd);
      case "stats": return await stats(args, cwd);
      case "doctor": return await doctor(cwd);
      case "shell": return await shell(cwd);
      case "runs": case "attach": case "cancel": case "pull": {
        if (args.some((arg) => arg === "--help" || arg === "-h")) { console.log(USAGE); return 0; }
        return await { runs: () => runs(cwd), attach: () => attach(args, cwd), cancel: () => cancel(args, cwd), pull: () => pull(args, cwd) }[command]();
      }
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
