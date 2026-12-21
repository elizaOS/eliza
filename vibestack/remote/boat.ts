// boat.dev: one sandbox per worktree, created from the repository's image (a
// saved snapshot) when there is one, kept on by its own jobs (`boat extend <id>`),
// stopped by boat's TTL once idle and resumed on the next command. Wraps the
// `boat` CLI, which owns login and keys.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { imageOf, recordImage } from "./image.ts";
import { BOAT_ON } from "./job.ts";
import { writeAtomically } from "./lock.ts";
import { BOAT_TYPES, cacheDir, ensureDir, loadMachine, readState, withLocalLock, writeState, type BoatType, type ProviderConfig } from "./machine.ts";
import { BOX_SHARE } from "./project.ts";
import { sshControl, sshRun, type Box, type BoxWant, type Provider, type SshTarget } from "./ssh.ts";

export { BOAT_TYPES };

const rank = (type: BoatType) => BOAT_TYPES.findIndex((t) => t.type === type);

/** The smallest type whose runs' share of its RAM holds the run limit, capped by `maxType`. */
export function boatTypeFor(memoryBytes: number, cpus: number, maxType: BoatType = "xlarge"): BoatType {
  const fits = BOAT_TYPES.slice(0, rank(maxType) + 1).find((t) => t.memoryGb * 1024 ** 3 * BOX_SHARE >= memoryBytes && t.cpus >= Math.min(cpus, 16));
  return fits?.type ?? maxType;
}

/**
 * The types `boat new` tries, largest first: `preferred` capped at the largest
 * type the plan makes available, then each smaller available one down to
 * `default`. An empty `available` means the plan did not say: try them all.
 */
export function boatTypesToTry(preferred: BoatType, available: readonly BoatType[]): BoatType[] {
  const types = BOAT_TYPES.map((t) => t.type).filter((type) => !available.length || available.includes(type));
  const top = types.findLast((type) => rank(type) <= rank(preferred)) ?? types[0]!;
  return types.filter((type) => type === top || (rank(type) < rank(top) && rank(type) >= rank("default"))).reverse();
}

export interface BoatPlan { plan: string | null; available: BoatType[]; remainingHours: number | null; activeSandboxes: number | null; maxActiveSandboxes: number | null }

/** The account's plan in `boat limits --json` output; every type counts as available when it lists none. */
export function parseBoatLimits(value: unknown): BoatPlan {
  const top = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const numberOf = (...values: unknown[]) => values.find((v): v is number => typeof v === "number") ?? null;
  const machineTypes = Array.isArray(top.machineTypes) ? (top.machineTypes as unknown[]) : null;
  return {
    plan: [top.sandboxPlanKey, top.planName, top.plan].find((v): v is string => typeof v === "string") ?? null,
    available: BOAT_TYPES.map((t) => t.type).filter((type) => !machineTypes || machineTypes.some((m) => findKey(m, "type") === type && findKey(m, "available") === true)),
    remainingHours: numberOf(top.creditBalanceHours, findKey(top.planIncluded, "vmHoursRemaining")),
    activeSandboxes: numberOf(top.activeSandboxes),
    maxActiveSandboxes: numberOf(top.maxActiveSandboxes, findKey(top.currentLimits, "activeSandboxes")),
  };
}

const PLAN_TTL_MS = 3_600_000;
/** How long `boat info` may fail for a sandbox `boat new` just made, and how often it is asked meanwhile. */
const NEW_INFO_MS = 60_000;
const NEW_INFO_POLL_MS = 2000;
/** How long a saved snapshot may take to become one new sandboxes can start from. */
const SNAPSHOT_READY_MS = 30 * 60_000;
let planMemo: { at: number; plan: Promise<BoatPlan> } | undefined;

/** `boat limits --json`, cached for an hour in memory and in the cache dir: it costs a round trip on a slow link. */
export async function boatPlan(): Promise<BoatPlan> {
  if (planMemo && Date.now() - planMemo.at < PLAN_TTL_MS) return planMemo.plan;
  const file = path.join(cacheDir(), "boat-limits.json");
  const entry: { at: number; plan?: Promise<BoatPlan> } = { at: Date.now() };
  const load = async (): Promise<BoatPlan> => {
    try {
      const cached = JSON.parse(fs.readFileSync(file, "utf8")) as { at: number; plan: BoatPlan };
      if (Date.now() - cached.at < PLAN_TTL_MS) return cached.plan;
    } catch { /* missing or torn: ask boat */ }
    const result = await runBoat(["limits", "--json"], { quiet: true });
    const plan = parseBoatLimits(result.code === 0 ? jsonValues(result.stdout)[0] : undefined);
    if (result.code === 0) {
      ensureDir(cacheDir());
      writeAtomically(file, JSON.stringify({ at: Date.now(), plan }));
    } else if (planMemo === entry) {
      planMemo = undefined;
    }
    return plan;
  };
  const pending = load();
  entry.plan = pending;
  planMemo = entry as { at: number; plan: Promise<BoatPlan> };
  pending.catch(() => { if (planMemo === entry) planMemo = undefined; });
  return pending;
}

export interface Sandbox { id: string; worktree: string; host: string | null; port: number | null; extendedAt: number; type: BoatType }

const note = (text: string) => process.stderr.write(`\u001b[2m[remote] ${text}\u001b[0m\n`);

/**
 * The longest a box with work goes between its own renewals, whatever its idle time: a client from before
 * boxes kept themselves on still sets a lifetime of ten minutes with every heartbeat, and a renewal a third
 * of thirty minutes later would come as that one runs out.
 */
const RENEW_MS = 4 * 60_000;

const KEY = path.join(os.homedir(), ".ssh", "ascii_box_ed25519");

/** How long a boat command may take before it is given up: creating, resuming or saving a sandbox moves a disk; the rest only ask. */
const boatTimeoutMs = (command: string | undefined) => (command === "new" || command === "resume" || command === "snapshot" ? 30 * 60_000 : 3 * 60_000);

function runBoat(args: readonly string[], options: { quiet?: boolean } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("boat", [...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BOAT_NO_UPDATE: "1" } });
    const timeoutMs = boatTimeoutMs(args[0]);
    const late = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ code: 124, stdout, stderr: `boat ${args[0] ?? ""} did not answer in ${Math.round(timeoutMs / 60_000)} minutes` });
    }, timeoutMs);
    late.unref();
    child.on("close", () => clearTimeout(late));
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (!options.quiet) note(`boat: ${chunk.toString().trimEnd()}`);
    });
    child.on("error", (error) => resolve({ code: 127, stdout, stderr: (error as NodeJS.ErrnoException).code === "ENOENT" ? "boat CLI not found; install it with `curl -fsSL https://boat.dev/install | sh`" : error.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/** Why a boat command failed: its JSON error on stdout, else the last stderr line. */
function failure(result: { code: number; stdout: string; stderr: string }): string {
  const error = jsonValues(result.stdout).map((value) => findKey(value, "error") ?? findKey(value, "message")).find((value) => typeof value === "string");
  return (error as string | undefined) ?? (result.stderr.trim().split("\n").at(-1) || `exit ${result.code}`);
}

async function boat(args: readonly string[], options: { quiet?: boolean } = {}): Promise<string> {
  const result = await runBoat(args, options);
  if (result.code !== 0) throw new Error(`boat ${args[0]}: ${failure(result)}`);
  return result.stdout;
}

/** What boat or ssh says when this machine has no network, or not yet: after a wake from sleep, Wi-Fi takes a while. */
const UNREACHABLE = /could not reach the Boat API|Could not resolve hostname|Network is unreachable|No route to host|Connection timed out|Operation timed out/i;
/** How long a box is asked for while the network is away, and how long between tries at most. */
const UNREACHABLE_MS = 60_000;
const UNREACHABLE_POLL_MS = 8000;

/** `work`, tried again for up to UNREACHABLE_MS while it fails for want of a network; any other failure is thrown at once. */
export async function whileUnreachable<T>(work: () => Promise<T>, limitMs = UNREACHABLE_MS): Promise<T> {
  const started = Date.now();
  for (let pollMs = 1000, told = false; ; pollMs = Math.min(UNREACHABLE_POLL_MS, pollMs * 2)) {
    try { return await work(); } catch (error) {
      const message = (error as Error).message;
      if (!UNREACHABLE.test(message) || Date.now() - started + pollMs > limitMs) throw error;
      if (!told) note(`cannot reach boat (${message.split("\n")[0]}); trying again for a minute`);
      told = true;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}

/** Every JSON value in `--json` output, whether one object or JSON lines. */
export function jsonValues(stdout: string): unknown[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try { return [JSON.parse(trimmed)]; } catch { /* JSON lines, or values beside other output */ }
  const lines = trimmed.split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  if (lines.length) return lines;
  const values: unknown[] = [];
  for (let at = 0; at < trimmed.length; at++) {
    if (trimmed[at] !== "{" && trimmed[at] !== "[") continue;
    let depth = 0, quoted = false, escaped = false;
    for (let end = at; end < trimmed.length; end++) {
      const ch = trimmed[end]!;
      if (quoted) { if (escaped) escaped = false; else if (ch === "\\") escaped = true; else if (ch === '"') quoted = false; continue; }
      if (ch === '"') quoted = true;
      else if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") {
        if (--depth !== 0) continue;
        try { values.push(JSON.parse(trimmed.slice(at, end + 1))); at = end; } catch { /* not a value: keep scanning */ }
        break;
      }
    }
  }
  return values;
}

/** The first value under `key` anywhere in `value`, depth first. */
export function findKey(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  if (key in value && (value as Record<string, unknown>)[key] !== null) return (value as Record<string, unknown>)[key];
  for (const child of Object.values(value)) {
    const found = findKey(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The SSH address in `boat info` output: `sshEndpoint` (host:port) when set, else `ip`. */
export function addressOf(info: unknown): { host: string; port: number | null } | null {
  const endpoint = findKey(info, "sshEndpoint");
  if (typeof endpoint === "string" && endpoint) {
    const match = endpoint.match(/^\[?([^\]]+?)\]?:(\d+)$/);
    if (match) return { host: match[1]!, port: Number(match[2]) };
    return { host: endpoint, port: null };
  }
  const ip = findKey(info, "ip");
  return typeof ip === "string" && ip ? { host: ip, port: null } : null;
}

export function boatProvider(name: string, config: Extract<ProviderConfig, { kind: "boat" }>): Provider {
  // Counted from the end of the last run: the box's jobs renew it (stayOn), and keepAlive from here.
  const ttlSeconds = Math.round((config.idleMinutes ?? 30) * 60);
  const knownHosts = path.join(ensureDir(cacheDir()), "boat_known_hosts");
  const targetOf = (sandbox: Sandbox): SshTarget => ({
    host: sandbox.host ?? "", port: sandbox.port, user: "user", identityFile: KEY,
    hostKeyAlias: `boat-${sandbox.id}`, knownHostsFile: knownHosts,
  });
  const boxOf = (sandbox: Sandbox): Box => ({ name: sandbox.id, ssh: targetOf(sandbox) });

  const ttlMs = ttlSeconds * 1000;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const info = async (id: string) => jsonValues(await boat(["info", id, "--json"], { quiet: true }))[0];
  const stateOf = (value: unknown) => String(findKey(value, "state") ?? "");
  /**
   * Whether an answer over ssh means the sandbox is on. It does while this machine renewed its lifetime less
   * than one lifetime ago; after that boat may have stopped it, and a stopped sandbox still answers ssh for
   * minutes, so boat is asked. When boat cannot be asked, ssh is believed, as the box agent checks again.
   */
  const on = async (sandbox: Sandbox) => Date.now() - sandbox.extendedAt < ttlMs || BOAT_ON.test(stateOf(await info(sandbox.id).catch(() => ({ state: "running" }))));
  const typeOf = (value: unknown) => BOAT_TYPES.find((t) => t.type === findKey(value, "type"))?.type ?? null;
  /** The type this project wants, capped by `maxType` and by what the plan allows. */
  const wantedType = async (want: BoxWant) => boatTypeFor(want.memoryBytes, want.cpus, boatTypesToTry(config.maxType ?? "xlarge", (await boatPlan()).available)[0]!);

  /** `boat info` of a sandbox `boat new` just made, which boat may not answer for at first. */
  async function infoOfNew(id: string): Promise<unknown> {
    for (let waited = 0; ; waited += NEW_INFO_POLL_MS) {
      try { return await info(id); } catch (error) {
        if (waited >= NEW_INFO_MS) throw error;
      }
      await sleep(NEW_INFO_POLL_MS);
    }
  }

  /** Only when boat itself says the sandbox is deleted or failed for good, never on a transient error. */
  async function gone(id: string): Promise<boolean> {
    const result = await runBoat(["info", id, "--json"], { quiet: true });
    const value = jsonValues(result.stdout)[0];
    if (result.code !== 0) return findKey(value, "code") === "not_found" || findKey(value, "status") === 404;
    return /delet|destroy|error|fail|expired/i.test(stateOf(value)) || typeof findKey(value, "dataExpiredAt") === "string";
  }

  /**
   * Resumes a stopped sandbox (waiting out transitions such as `stopping`),
   * restarts its TTL from now, then authorizes our key and re-pins the host
   * key, which change on every resume. A stopped sandbox smaller than the
   * project wants resumes at the wanted size; a running one is never stopped
   * for it, since another command may be using it.
   */
  async function wake(want: BoxWant, id: string, justCreated = false): Promise<Sandbox> {
    const [initial, wanted] = await Promise.all([justCreated ? infoOfNew(id) : info(id), wantedType(want)]);
    let current = initial;
    let pollMs = 500;
    for (let waited = 0; /ing$/i.test(stateOf(current)) && !/running/i.test(stateOf(current)) && waited < 180_000;) {
      await sleep(pollMs);
      waited += pollMs;
      pollMs = Math.min(2000, pollMs * 2);
      current = await info(id);
    }
    const have = typeOf(current);
    const grow = have !== null && rank(have) < rank(wanted);
    if (!BOAT_ON.test(stateOf(current))) {
      note(`resuming boat sandbox ${id} (${stateOf(current) || "unknown state"}${grow ? `, ${have} -> ${wanted}` : ""})`);
      const resized = grow ? await runBoat(["resume", id, "--type", wanted, "--json"], { quiet: true }) : null;
      if (resized && resized.code !== 0) note(`boat refused to resume ${id} as ${wanted}: ${failure(resized)}`);
      if (resized?.code !== 0) await boat(["resume", id, "--json"], { quiet: true });
      current = await info(id);
    } else if (grow) {
      note(`boat sandbox ${id} is ${have}; this project wants ${wanted} (\`vibestack-remote destroy\` recreates it at that size)`);
    }
    if (!justCreated) await runBoat(["extend", id, "--ttl", String(ttlSeconds)], { quiet: true });
    await boat(["ssh", id, "true"], { quiet: true });
    const address = addressOf(current);
    if (!address) throw new Error(`boat info ${id} has no ip or sshEndpoint`);
    await removeHostKey(`boat-${id}`);
    const sandbox: Sandbox = { id, worktree: want.worktree.path, ...address, extendedAt: Date.now(), type: typeOf(current) ?? "default" };
    writeState("boat", want.worktree.key, sandbox);
    return sandbox;
  }

  function removeHostKey(alias: string): Promise<void> {
    return withLocalLock("boat-known-hosts", () => {
      if (!fs.existsSync(knownHosts)) return;
      const lines = fs.readFileSync(knownHosts, "utf8").split("\n").filter((line) => line && !line.startsWith(`${alias} `) && !line.startsWith(`${alias},`));
      writeAtomically(knownHosts, lines.length ? lines.join("\n") + "\n" : "", { mode: 0o600 });
    });
  }

  /** The account's saved snapshots by name, with boat's status for each: "ready" once new sandboxes can start from it. */
  async function savedSnapshots(): Promise<Map<string, string>> {
    const listed = findKey(jsonValues(await boat(["snapshots", "--limit", "1", "--json"], { quiet: true }))[0], "named");
    return new Map((Array.isArray(listed) ? listed as unknown[] : []).flatMap((saved) => {
      const snapshot = findKey(saved, "name");
      return typeof snapshot === "string" ? [[snapshot, String(findKey(saved, "status") ?? "")] as const] : [];
    }));
  }

  /** Saves the sandbox under `snapshot` and waits until new sandboxes can start from it, so an image is recorded only once it is usable. */
  async function saveSnapshot(box: Box, snapshot: string) {
    await boat(["snapshot", box.name, snapshot], { quiet: true });
    for (let waited = 0; ; waited += 5000) {
      const status = (await savedSnapshots()).get(snapshot);
      if (status === "ready") return;
      if (status !== undefined && /fail|error|delet/i.test(status)) throw new Error(`boat snapshot ${snapshot}: ${status}`);
      if (waited >= SNAPSHOT_READY_MS) throw new Error(`boat snapshot ${snapshot} was not ready after ${SNAPSHOT_READY_MS / 60_000} minutes (${status ?? "not listed"})`);
      await sleep(5000);
    }
  }

  /** A sandbox of this label that boat still keeps: one an earlier `boat new` made though its answer never came. */
  async function labelled(label: string): Promise<string | null> {
    const values = jsonValues(await boat(["list", "--all", "--json"], { quiet: true }));
    const items = values.flatMap((value) => (Array.isArray(value) ? value : Array.isArray(findKey(value, "sandboxes")) ? findKey(value, "sandboxes") as unknown[] : [value]));
    const found = items.find((item) => findKey(item, "name") === label && !/delet|destroy|error|fail|expired/i.test(stateOf(item)));
    const id = findKey(found, "id");
    return typeof id === "string" ? id : null;
  }

  /** Records a sandbox before it is woken, so a crash mid-wake leaves one the next command resumes, not an orphan. */
  const adopt = (want: BoxWant, id: string, type: BoatType) =>
    writeState("boat", want.worktree.key, { id, worktree: want.worktree.path, host: null, port: null, extendedAt: Date.now(), type } satisfies Sandbox);

  async function create(want: BoxWant): Promise<Sandbox> {
    let image = imageOf(loadMachine(), name, want.worktree.repoKey)?.name;
    const label = `vs ${path.basename(want.worktree.path)} ${want.worktree.key.slice(-10)}`;
    const earlier = await labelled(label).catch(() => null);
    if (earlier) {
      note(`adopting boat sandbox ${earlier}, which an earlier command made for this worktree`);
      adopt(want, earlier, "default");
      return wake(want, earlier);
    }
    // Plans refuse some sizes (xlarge needs $100/month, trials stop at default): step down until boat accepts one.
    const types = boatTypesToTry(boatTypeFor(want.memoryBytes, want.cpus, config.maxType), (await boatPlan()).available);
    for (const type of types) {
      const spec = BOAT_TYPES[rank(type)]!;
      const make = (from: string | undefined) => {
        note(`creating boat sandbox (${type}: ${spec.cpus} vCPU, ${spec.memoryGb} GB${spec.rate ? `, ${spec.rate}x rate` : ""}${from ? `, from ${from}` : ""})`);
        return runBoat(["new", "--type", type, "--name", label, "--ttl", String(ttlSeconds), ...(from ? ["--from", from] : []), "--json"], { quiet: true });
      };
      let result = await make(image);
      // An image another machine replaced, or someone removed: a plain sandbox works, and the next green run saves a new image.
      if (result.code !== 0 && image && !(await savedSnapshots().catch(() => new Map([[image, ""]]))).has(image)) {
        note(`the image ${image} no longer exists (${failure(result)}); starting without one`);
        await recordImage(name, want.worktree.repoKey, null, image);
        image = undefined;
        result = await make(image);
      }
      // A `new` that never answered may still make its sandbox: no smaller one is asked for beside it, and the next command adopts it.
      const late = result.code === 124 ? await labelled(label).catch(() => null) : null;
      if (result.code === 124 && !late) throw new Error(`boat new: ${failure(result)}; the next command adopts the sandbox if boat made it`);
      if (result.code !== 0 && !late) {
        if (type !== types.at(-1) && !UNREACHABLE.test(failure(result))) { note(`boat refused ${type}: ${failure(result)}`); continue; }
        throw new Error(`boat new: ${failure(result)}`);
      }
      const events = jsonValues(result.stdout);
      const id = late ?? findKey(events.find((event) => findKey(event, "event") === "ready") ?? events.at(-1), "id");
      if (typeof id !== "string") throw new Error(`boat new did not report a sandbox id: ${result.stdout.slice(0, 200)}`);
      adopt(want, id, type);
      if (spec.memoryGb * 1024 ** 3 * BOX_SHARE < want.memoryBytes) {
        note(`this project's largest command reserves ${Math.round(want.memoryBytes / 1024 ** 3 * 10) / 10} GB; on ${type} (${spec.memoryGb} GB), the largest your boat plan allows, it runs alone with ${Math.floor(spec.memoryGb * BOX_SHARE * 10) / 10} GB, and its tasks wait for room`);
      }
      return wake(want, id, true);
    }
    throw new Error("boat refused every sandbox size");
  }

  return {
    name,
    async acquire(want) {
      const fast = readState<Sandbox>("boat", want.worktree.key);
      if (fast?.host && (await sshControl(boxOf(fast).ssh, "check")) && (await on(fast))) return boxOf(fast);
      // One creator per worktree: concurrent first commands share one sandbox.
      return whileUnreachable(() => withLocalLock(`boat-${want.worktree.key}`, async () => {
        const known = readState<Sandbox>("boat", want.worktree.key);
        if (known?.host) {
          const running = await on(known);
          if (running && (await sshRun(boxOf(known).ssh, "true", { timeoutMs: 20_000 })).code === 0) return boxOf(known);
          // Whatever still answers there is not the sandbox the wake below brings back.
          if (!running) await sshControl(boxOf(known).ssh, "exit");
        }
        if (known) {
          try { return boxOf(await wake(want, known.id)); } catch (error) {
            if (!(await gone(known.id))) throw error;
            note(`sandbox ${known.id} is gone (${(error as Error).message}); creating a new one`);
            await runBoat(["delete", known.id, "--yes"], { quiet: true });
          }
        }
        return boxOf(await create(want));
      }));
    },
    async existing(want, resume) {
      const known = readState<Sandbox>("boat", want.worktree.key);
      if (!known) return { kind: "none" };
      if (resume) {
        if (known.host && (await sshControl(boxOf(known).ssh, "check")) && (await on(known))) return { kind: "box", box: boxOf(known) };
        return whileUnreachable(() => withLocalLock(`boat-${want.worktree.key}`, async () => ({ kind: "box", box: boxOf(await wake(want, known.id)) })));
      }
      const state = await info(known.id).then(stateOf, async (error: unknown) => { if (await gone(known.id)) return null; throw error; });
      if (state === null) return { kind: "none" };
      return known.host && BOAT_ON.test(state) ? { kind: "box", box: boxOf(known) } : { kind: "stopped", name: known.id };
    },
    async recover(want, failed) {
      await sshControl(failed.ssh, "exit");
      return whileUnreachable(() => withLocalLock(`boat-${want.worktree.key}`, async () => boxOf(await wake(want, failed.name))));
    },
    // By its name: boat's `self` needs BOAT_ID, which a box's own shell does not always set.
    stayOn: (box) => ({ argv: ["boat", "extend", box.name, "--ttl", String(ttlSeconds)], everyMs: Math.min(ttlMs / 3, RENEW_MS), idleMs: ttlMs }),
    /** boat's TTL counts from the last start or extend, not from idleness: renew it while runs last. */
    async keepAlive(box, want) {
      const known = readState<Sandbox>("boat", want.worktree.key);
      if (known && Date.now() - known.extendedAt < ttlMs / 3) return;
      const result = await runBoat(["extend", box.name, "--ttl", String(ttlSeconds)], { quiet: true });
      if (known && result.code === 0) writeState("boat", want.worktree.key, { ...known, extendedAt: Date.now() });
    },
    async list() {
      const values = jsonValues(await boat(["list", "--all", "--json"], { quiet: true }));
      const items = values.flatMap((value) => (Array.isArray(value) ? value : Array.isArray(findKey(value, "sandboxes")) ? findKey(value, "sandboxes") as unknown[] : [value]));
      return items.map((item) => ({
        name: String(findKey(item, "id") ?? "?"),
        state: String(findKey(item, "state") ?? "?"),
        detail: `${String(findKey(item, "name") ?? "")} ${String(findKey(item, "type") ?? findKey(item, "size") ?? "")}`.trim(),
        ...(Date.parse(String(findKey(item, "stoppedAt") ?? "")) ? { stoppedAt: Date.parse(String(findKey(item, "stoppedAt"))) } : {}),
      }));
    },
    async stop(id) { await boat(["stop", id, "--yes"]); },
    async destroy(id) { await boat(["delete", id, "--yes"]); },
    async destroyIfStopped(id) {
      if (!/^stopped$/i.test(stateOf(await info(id)))) return false;
      await boat(["delete", id, "--yes"]);
      return true;
    },
    images: {
      save: saveSnapshot,
      async remove(snapshot) { await boat(["snapshot", "rm", snapshot], { quiet: true }); },
      async list() { return [...(await savedSnapshots()).keys()]; },
    },
  };
}
