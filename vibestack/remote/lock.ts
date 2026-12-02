// A directory lock for processes on one machine: the holder's pid is written
// before the lock becomes visible (atomic rename), and a lock whose holder is
// gone, or that is older than `staleMs`, is taken over. One waiter at a time
// breaks a stale lock, deciding again once it alone may, so a lock another
// waiter has just taken over is never broken in its place. A lock is moved
// aside before it is removed: a rename onto the emptied directory would
// otherwise take the lock while it is half removed.
import fs from "node:fs";
import path from "node:path";

const holderAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const BREAKER_STALE_MS = 10_000;
const unique = (lock: string) => `${lock}.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;

function remove(lock: string) {
  const aside = `${unique(lock)}.gone`;
  try { fs.renameSync(lock, aside); } catch { return; }
  fs.rmSync(aside, { recursive: true, force: true });
}

function isStale(lock: string, staleMs: number): boolean | null {
  try {
    const holder = Number(fs.readFileSync(path.join(lock, "pid"), "utf8"));
    return !holderAlive(holder) || Date.now() - fs.statSync(lock).mtimeMs > staleMs;
  } catch { return null; }
}

export async function withLock<T>(lock: string, body: () => T | Promise<T>, staleMs = 60 * 60_000): Promise<T> {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (;;) {
    const scratch = unique(lock);
    fs.mkdirSync(scratch);
    fs.writeFileSync(path.join(scratch, "pid"), String(process.pid));
    try {
      fs.renameSync(scratch, lock);
      break;
    } catch {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
    const stale = isStale(lock, staleMs);
    if (stale === null) continue;
    if (!stale) {
      await sleep(100);
      continue;
    }
    const breaker = `${lock}.break`;
    try { fs.mkdirSync(breaker); } catch {
      try { if (Date.now() - fs.statSync(breaker).mtimeMs > BREAKER_STALE_MS) fs.rmdirSync(breaker); } catch { /* released meanwhile */ }
      await sleep(20);
      continue;
    }
    try {
      if (isStale(lock, staleMs)) remove(lock);
    } finally {
      fs.rmSync(breaker, { recursive: true, force: true });
    }
  }
  try { return await body(); } finally { remove(lock); }
}
