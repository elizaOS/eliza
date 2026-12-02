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

export interface BoxStatus { readonly name: string; readonly state: string; readonly detail: string }

export interface Provider {
  readonly name: string;
  /** Idempotent: creates, resumes or selects; resolves once sshd answers. */
  acquire(want: BoxWant): Promise<Box>;
  /** Called when a connection to a previously acquired box fails. */
  recover(want: BoxWant, failed: Box): Promise<Box>;
  /** Called at run start and while a run lasts; providers that auto-stop extend their timer. */
  keepAlive(box: Box, want: BoxWant): Promise<void>;
  /** How a box keeps itself on while it has work; null when this provider's boxes never stop. */
  stayOn(): StayOn | null;
  list(): Promise<BoxStatus[]>;
  stop(name: string): Promise<void>;
  destroy(name: string): Promise<void>;
  /** Saves a warmed box as the repository's template, when the provider has templates. */
  saveTemplate(box: Box, worktree: Worktree): Promise<string | null>;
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

export const destination = (target: SshTarget) => (target.user ? `${target.user}@${target.host}` : target.host);

const quote = (arg: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`);
export const shellQuote = (args: readonly string[]) => args.map(quote).join(" ");

/** For GIT_SSH_COMMAND: git appends the destination and the remote command. */
export const gitSshCommand = (target: SshTarget) => shellQuote(["ssh", ...sshOptions(target)]);

export function repoUrl(target: SshTarget, repoKey: string): string {
  const host = target.host.includes(":") ? `[${target.host}]` : target.host;
  return `ssh://${target.user ? `${target.user}@` : ""}${host}${target.port ? `:${target.port}` : ""}/~/.vibestack/repos/${repoKey}.git`;
}

/** Runs one command on the box over the shared connection. */
export function sshRun(target: SshTarget, command: string, options: { input?: string | Buffer; timeoutMs?: number } = {}): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("ssh", [...sshOptions(target), destination(target), command], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const timer = options.timeoutMs ? setTimeout(() => child.kill("SIGTERM"), options.timeoutMs) : null;
    child.on("error", (error) => resolve({ code: 255, stdout: Buffer.alloc(0), stderr: error.message }));
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 255, stdout: Buffer.concat(out), stderr });
    });
    child.stdin.end(options.input ?? "");
  });
}

/** ssh -O control commands (forward, cancel, check, exit) on the master connection. */
export function sshControl(target: SshTarget, operation: string, extra: string[] = []): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("ssh", [...sshOptions(target), "-O", operation, ...extra, destination(target)], { timeout: 10_000 }, (error) => resolve(!error));
  });
}

