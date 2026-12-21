// The SSH side of every box, and the Provider interface: how the client
// reaches a machine, whatever created it.
import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { controlDir, ensureDir, type Worktree } from "./machine.ts";
import type { StayOn } from "./wire.ts";

export interface SshTarget {
  readonly host: string;
  readonly port: number | null;
  readonly user: string | null;
  readonly identityFile: string | null;
  /** boat: the address and host key change on every resume. */
  readonly hostKeyAlias: string | null;
  readonly knownHostsFile: string | null;
}

export interface Box { readonly name: string; readonly ssh: SshTarget }

export interface BoxWant {
  readonly worktree: Worktree;
  readonly memoryBytes: number;
  readonly cpus: number;
  readonly pinned: string | null;
}

/** `stoppedAt`: when the provider stopped it, for a stopped sandbox it can say so of. */
export interface BoxStatus { readonly name: string; readonly state: string; readonly detail: string; readonly stoppedAt?: number }

/** The box a worktree already has: reachable, stopped by its provider (`name`), or none yet. */
export type Existing = { readonly kind: "box"; readonly box: Box } | { readonly kind: "stopped"; readonly name: string } | { readonly kind: "none" };

export interface Provider {
  readonly name: string;
  /** Idempotent: creates, resumes or selects; resolves once sshd answers. */
  acquire(want: BoxWant): Promise<Box>;
  /** The box this worktree already has. Never creates one, and resumes a stopped one only when `resume`. */
  existing(want: BoxWant, resume: boolean): Promise<Existing>;
  /** Called when a connection to a previously acquired box fails. */
  recover(want: BoxWant, failed: Box): Promise<Box>;
  /** Called at run start and while a run lasts; providers that auto-stop extend their timer. */
  keepAlive(box: Box, want: BoxWant): Promise<void>;
  /** How `box` keeps itself on while it has work; null when this provider's boxes never stop. */
  stayOn(box: Box): StayOn | null;
  list(): Promise<BoxStatus[]>;
  stop(name: string): Promise<void>;
  destroy(name: string): Promise<void>;
  /** Deletes the box only if its provider still reports it stopped; says whether it did. */
  destroyIfStopped?(name: string): Promise<boolean>;
  /** Null: this provider's boxes are always on and keep their own state, so none starts as a copy of another. */
  readonly images: ImageStore | null;
}

/** Saved copies of whole boxes, by name, that the provider starts new boxes from (image.ts). */
export interface ImageStore {
  /** Saves the box's disk under `name`; resolves once new boxes can start from it. */
  save(box: Box, name: string): Promise<void>;
  remove(name: string): Promise<void>;
  /** The names new boxes can start from now. */
  list(): Promise<string[]>;
}

export function sshOptions(target: SshTarget): string[] {
  ensureDir(controlDir());
  const options = [
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${path.join(controlDir(), "%C")}`,
    "-o", "ControlPersist=600",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=8",
    "-o", "ConnectTimeout=15",
    // Dev servers send megabytes of uncompressed JavaScript; on a slow link
    // compressing it is the difference between minutes and seconds.
    "-o", "Compression=yes",
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=accept-new",
  ];
  if (target.port) options.push("-p", String(target.port));
  if (target.identityFile) options.push("-i", target.identityFile, "-o", "IdentitiesOnly=yes");
  if (target.hostKeyAlias) options.push("-o", `HostKeyAlias=${target.hostKeyAlias}`);
  if (target.knownHostsFile) options.push("-o", `UserKnownHostsFile=${target.knownHostsFile}`);
  return options;
}

// The destination is the first non-option argument to ssh; a host or user spelled
// like `-oProxyCommand=...` would be read as another option, not as an address.
const validateDestination = (target: SshTarget) => {
  const part = (value: string | null) => !!value && !value.startsWith("-") && !/[\s@]/.test(value);
  if (!part(target.host) || (target.user !== null && target.user !== "" && !part(target.user)))
    throw new Error("Invalid SSH destination");
};

export const destination = (target: SshTarget) => {
  validateDestination(target);
  return target.user ? `${target.user}@${target.host}` : target.host;
};

const quote = (arg: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`);
export const shellQuote = (args: readonly string[]) => args.map(quote).join(" ");

/** For GIT_SSH_COMMAND: git appends the destination and the remote command. */
export const gitSshCommand = (target: SshTarget) => {
  validateDestination(target);
  return shellQuote(["ssh", ...sshOptions(target)]);
};

export function repoUrl(target: SshTarget, repoKey: string): string {
  validateDestination(target);
  const host = target.host.includes(":") ? `[${target.host}]` : target.host;
  return `ssh://${target.user ? `${target.user}@` : ""}${host}${target.port ? `:${target.port}` : ""}/~/.vibestack/repos/${repoKey}.git`;
}

/** Runs one command on the box over the shared connection. */
export function sshRun(target: SshTarget, command: string, options: { input?: string | Buffer; timeoutMs?: number } = {}): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("ssh", [...sshOptions(target), destination(target), command], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let stderr = "";
    let settled = false;
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    let killTimer: NodeJS.Timeout | null = null;
    const finish = (result: { code: number; stdout: Buffer; stderr: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };
    const timer = options.timeoutMs ? setTimeout(() => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
        finish({ code: 124, stdout: Buffer.concat(out), stderr: stderr || `ssh timed out after ${options.timeoutMs}ms` });
      }, 2000);
      killTimer.unref();
    }, options.timeoutMs) : null;
    child.on("error", (error) => finish({ code: 255, stdout: Buffer.alloc(0), stderr: error.message }));
    child.on("close", (code) => finish({ code: code ?? 255, stdout: Buffer.concat(out), stderr }));
    child.stdin.end(options.input ?? "");
  });
}

/** ssh -O control commands (forward, cancel, check, exit) on the master connection. */
export function sshControl(target: SshTarget, operation: string, extra: string[] = []): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("ssh", [...sshOptions(target), "-O", operation, ...extra, destination(target)], { timeout: 10_000 }, (error) => resolve(!error));
  });
}

