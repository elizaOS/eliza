// A directory lock for processes on one machine: the holder's pid and the
// machine's boot are written before the lock becomes visible (atomic rename),
// and the holder touches the lock while it lives, so only a lock whose holder
// is gone, that another boot left (a box that stopped, or the image a box was
// made from), or that nobody touched for `staleMs` (a reused pid), is taken
// over. One waiter at a time breaks a stale lock, deciding again once it alone
// may, so a lock another waiter has just taken over is never broken in its
// place. A lock is moved aside before it is removed: a rename onto the emptied
// directory would otherwise take the lock while it is half removed.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// eslint-disable-next-line no-control-regex
export function lockText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

export function lockPath(value: string): string {
  const plain = lockText(value).replace(/\/+$/, "")
  if (!plain) throw new Error("Lock path is empty")
  return plain
}

export function lockPid(value: unknown): number {
  const plain = typeof value === "string" ? lockText(value) : value
  const pid = typeof plain === "number" ? plain
    : typeof plain === "string" && /^[0-9](?:_?[0-9])*$/.test(plain) ? Number(plain.replace(/_/g, "")) : NaN
  return Number.isSafeInteger(pid) && pid > 0 ? pid : NaN
}

export function lockNumber(value: unknown, fallback: number): number {
  const plain = typeof value === "string" ? lockText(value) : value
  const number = typeof plain === "number" ? plain
    : typeof plain === "string" && /^-?[0-9](?:_?[0-9])*(?:\.[0-9]+)?$/.test(plain) ? Number(plain.replace(/_/g, "")) : NaN
  return Number.isFinite(number) ? number : fallback
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const BREAKER_STALE_MS = 10_000;
const BREAKER_GRACE_MS = 200;
const CONTENTION_CODES = new Set(["EEXIST", "ENOTEMPTY", "EBUSY", "EISDIR"]);
const VANISHED_MS = 5;
const unique = (lock: string) => `${lock}.${process.pid}.${randomBytes(4).toString("hex")}`;

export function writeAtomically(rawFile: string, content: string | Buffer, options: { mode?: number; dirMode?: number } = {}): void {
  const file = lockText(rawFile)
  fs.mkdirSync(path.dirname(file), { recursive: true, ...(options.dirMode !== undefined ? { mode: options.dirMode } : {}) });
  const scratch = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(scratch, content, options.mode !== undefined ? { mode: options.mode } : undefined);
    if (options.mode !== undefined) fs.chmodSync(scratch, options.mode);
    fs.renameSync(scratch, file);
  } catch (error) {
    fs.rmSync(scratch, { force: true });
    throw error;
  }
}

export async function appendJsonlRotated(rawFile: string, entry: unknown, rawLockPath: string, rawMaxBytes: number = 5 * 1024 * 1024, rawKeepLines: number = 5000): Promise<void> {
  const file = lockText(rawFile)
  const plainLock = lockPath(rawLockPath)
  const maxBytes = lockNumber(rawMaxBytes, 5 * 1024 * 1024)
  const keepLines = Math.floor(lockNumber(rawKeepLines, 5000))
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(entry) + "\n");
  try {
    if (fs.statSync(file).size <= maxBytes) return;
    await withLock(plainLock, () => {
      if (fs.statSync(file).size <= maxBytes) return;
      const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
      const kept = (keepLines === 0 ? [] : lines.slice(-keepLines)).join("\n") + (keepLines === 0 ? "" : "\n");
      writeAtomically(file, kept);
    }, 60_000);
  } catch { /* best-effort rotation */ }
}
const read = (file: string) => { try { return lockText(fs.readFileSync(file, "utf8")); } catch { return null; } };
/** This boot of the machine; "" where the kernel names none, so every lock there is this boot's. */
const BOOT = (read("/proc/sys/kernel/random/boot_id") ?? "").toLowerCase().replace(/^\{|\}$/g, "");

/** Marks a lock as held now: a waiter takes its lock with the time it last waited, not the time it began to. */
const touch = (dir: string) => { const at = new Date(); try { fs.utimesSync(dir, at, at); } catch { /* removed under us */ } };

function holderAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isContentionError(error: unknown): boolean {
  const rawCode = (error as NodeJS.ErrnoException | undefined)?.code;
  const code = rawCode === undefined ? undefined : lockText(rawCode).toUpperCase();
  if (!code) return false;
  if (CONTENTION_CODES.has(code)) return true;
  return process.platform === "win32" && (code === "EPERM" || code === "EACCES");
}

function removeUnchecked(lock: string) {
  const aside = `${unique(lock)}.gone`;
  try { fs.renameSync(lock, aside); } catch { return; }
  fs.rmSync(aside, { recursive: true, force: true });
}

function readOwner(lock: string): string | undefined {
  try { return lockText(fs.readFileSync(path.join(lockPath(lock), "owner"), "utf8")); } catch { return undefined; }
}

async function withBreakerLock(lock: string, body: () => void): Promise<void> {
  const breaker = `${lock}.break`;
  let untouched: { readonly mtimeMs: number; readonly since: number } | null = null;
  for (;;) {
    try {
      fs.mkdirSync(breaker);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") throw error;
      try {
        const { mtimeMs } = fs.statSync(breaker);
        if (!untouched || untouched.mtimeMs !== mtimeMs) untouched = { mtimeMs, since: performance.now() };
        if (Date.now() - mtimeMs > BREAKER_STALE_MS && performance.now() - untouched.since > BREAKER_GRACE_MS) fs.rmdirSync(breaker);
      } catch {
        untouched = null;
      }
      await sleep(20);
    }
  }
  try {
    body();
  } finally {
    fs.rmSync(breaker, { recursive: true, force: true });
  }
}

/** How often a holder touches its lock. */
const refreshMsOf = (staleMs: number) => Math.min(60_000, Math.max(10, Math.floor(staleMs / 4)));

/**
 * One waiter's view of a lock: true when it may take it over, false while its holder lives, null when it vanished.
 * A live holder's lock older than `staleMs` is taken over only once it stayed untouched for two of the holder's
 * touches by this waiter's awake clock: after a machine resumes from a suspend every lock looks old until its
 * holder, resumed too, touches it again.
 */
function staleness(lock: string, staleMs: number): () => boolean | null {
  let untouched: { readonly mtimeMs: number; readonly since: number } | null = null;
  return () => {
    try {
      const holder = lockPid(fs.readFileSync(path.join(lock, "pid"), "utf8"));
      const boot = (read(path.join(lock, "boot")) ?? BOOT).toLowerCase().replace(/^\{|\}$/g, "");
      if (boot !== BOOT || !holderAlive(holder)) return true;
      const { mtimeMs } = fs.statSync(lock);
      if (Date.now() - mtimeMs <= staleMs) { untouched = null; return false; }
      if (untouched?.mtimeMs !== mtimeMs) untouched = { mtimeMs, since: performance.now() };
      return performance.now() - untouched.since > 2 * refreshMsOf(staleMs);
    } catch { return null; }
  };
}

/**
 * Takes `lock`, waiting for a live holder until `deadline` (epoch ms), and
 * returns the token that marks this holder; null when the deadline passed
 * first. Throws when the lock can never be taken: its directory is gone or its
 * path is not a lock.
 */
async function acquire(rawLock: string, rawStaleMs: number, deadline: number): Promise<string | null> {
  const lock = lockPath(rawLock)
  const staleMs = lockNumber(rawStaleMs, 60 * 60_000)
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const scratch = unique(lock);
  const owner = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  fs.mkdirSync(scratch);
  fs.writeFileSync(path.join(scratch, "pid"), String(process.pid));
  fs.writeFileSync(path.join(scratch, "owner"), owner);
  fs.writeFileSync(path.join(scratch, "boot"), BOOT);
  let acquired = false;
  let waitMs = 25;
  const isStale = staleness(lock, staleMs);
  try {
    for (;;) {
      try {
        touch(scratch);
        fs.renameSync(scratch, lock);
        acquired = true;
        return owner;
      } catch (error) {
        if (!isContentionError(error)) throw error;
      }
      if (Date.now() >= deadline) return null;
      const stale = isStale();
      if (stale === null) {
        await sleep(VANISHED_MS);
        waitMs = 25;
        continue;
      }
      if (!stale) {
        await sleep(Math.min(waitMs, Math.max(1, deadline - Date.now())));
        waitMs = Math.min(250, waitMs * 2);
        continue;
      }
      await withBreakerLock(lock, () => {
        if (isStale()) removeUnchecked(lock);
      });
      waitMs = 25;
    }
  } finally {
    if (!acquired) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function holding<T>(rawLock: string, rawOwner: string, rawStaleMs: number, body: () => T | Promise<T>): Promise<T> {
  const lock = lockPath(rawLock)
  const owner = lockText(rawOwner)
  const staleMs = lockNumber(rawStaleMs, 60 * 60_000)
  const refreshMs = refreshMsOf(staleMs);
  const heartbeat = setInterval(() => {
    try {
      if (readOwner(lock) === owner) touch(lock);
    } catch { /* lock released or replaced */ }
  }, refreshMs);
  heartbeat.unref();
  try { return await body(); } finally {
    clearInterval(heartbeat);
    try {
      await withBreakerLock(lock, () => {
        if (readOwner(lock) === owner) removeUnchecked(lock);
      });
    } catch { /* parent dir removed */ }
  }
}

export async function withLock<T>(lock: string, body: () => T | Promise<T>, staleMs = 60 * 60_000): Promise<T> {
  const owner = await acquire(lock, staleMs, Infinity);
  return holding(lock, owner!, staleMs, body);
}

/** withLock for a caller with a deadline (epoch ms): `missed` when a live holder kept the lock past it, and `body` never ran. */
export async function withLockBy<T, M>(lock: string, deadline: number, body: () => T | Promise<T>, missed: M, staleMs = 60 * 60_000): Promise<T | M> {
  const owner = await acquire(lock, staleMs, deadline);
  return owner === null ? missed : holding(lock, owner, staleMs, body);
}
