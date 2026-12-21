import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { addressOf, boatProvider, boatTypeFor, findKey, jsonValues } from "../boat.ts";
import { judge, keepOn, openJournal, PREPARE_MS, replaces, stallCpuMs, type JobClock, type Lifetime, type Replacing } from "../job.ts";
import { appendJsonlRotated, withLock, withLockBy, writeAtomically } from "../lock.ts";
import { findWorktree, normalizeOrigin, readState } from "../machine.ts";
import { sandboxOf } from "../box.ts";
import { providerFor } from "../provider.ts";
import { decodeFromBox, type FromBox, type Numbered, type RunRecord } from "../wire.ts";
import { dirs, fakeTools, git, registerCleanup, repo, write } from "./helpers.ts";

registerCleanup();

describe("jobs", () => {
  const MIN = 60_000;
  const result: Lifetime = { kind: "result", ceilingMs: 1440 * MIN, stallMs: 45 * MIN };
  const service: Lifetime = { kind: "service", orphanMs: 12 * 60 * MIN };
  /**
   * A clock `age` after the job started, its client last heard `silent` ago, its last progress `idle` ago. Unless `more` says
   * otherwise its command started with it, a client is linked, it waits for nothing of a client's and listens on no port.
   */
  const at = (age: number, silent: number, idle: number, confirmed = true, more: Partial<JobClock> = {}): [JobClock, number] =>
    [{ startedAt: 0, commandAt: 0, lastClientAt: age - silent, lastProgressAt: age - idle, confirmed, linked: true, needsClient: false, listening: false, ...more }, age];
  const alone = { linked: false };

  it("stops a job only by its lifetime: unconfirmed, ceiling and stall for checks, client silence for dev servers", () => {
    const rows: [string, Lifetime, [JobClock, number], ReturnType<typeof judge>][] = [
      ["unconfirmed within the lease", result, at(200_000, 200_000, 0, false), { kind: "go" }],
      ["unconfirmed past the lease", result, at(241_000, 0, 0, false), { kind: "stop", reason: "orphaned" }],
      ["unconfirmed dev server past the lease", service, at(241_000, 0, 0, false), { kind: "stop", reason: "orphaned" }],
      ["check whose client is silent for a day", result, at(1000 * MIN, 999 * MIN, 0), { kind: "go" }],
      ["check past its ceiling", result, at(1441 * MIN, 0, 0), { kind: "stop", reason: "ceiling" }],
      ["check past its ceiling and stalled", result, at(1441 * MIN, 0, 50 * MIN), { kind: "stop", reason: "ceiling" }],
      ["check with no progress for the stall window", result, at(100 * MIN, 0, 46 * MIN), { kind: "stop", reason: "stalled" }],
      ["check with progress just inside the stall window", result, at(100 * MIN, 0, 44 * MIN), { kind: "go" }],
      ["dev server with a silent client inside its window", service, at(700 * MIN, 600 * MIN, 600 * MIN), { kind: "go" }],
      ["dev server with a silent client past its window", service, at(800 * MIN, 721 * MIN, 0), { kind: "stop", reason: "orphaned" }],
      ["dev server running for days with a client", service, at(5000 * MIN, 0, 5000 * MIN), { kind: "go" }],
    ];
    expect(rows.map(([name, lifetime, [clock, now]]) => [name, judge(clock, lifetime, now)])).toEqual(rows.map(([name, , , verdict]) => [name, verdict]));
  });

  it("counts a check's ceiling from its command's start, bounds its preparation apart, gives a job that waits for a client's files the lease, and a server nobody can reach ten idle minutes", () => {
    const quick: Lifetime = { kind: "result", ceilingMs: 5 * MIN, stallMs: 45 * MIN };
    const rows: [string, Lifetime, [JobClock, number], ReturnType<typeof judge>][] = [
      ["check whose command started late, inside its ceiling from then", result, at(1500 * MIN, 0, 0, true, { commandAt: 100 * MIN }), { kind: "go" }],
      ["check whose command started late, past its ceiling from then", result, at(1541 * MIN, 0, 0, true, { commandAt: 100 * MIN }), { kind: "stop", reason: "ceiling" }],
      ["check still preparing for longer than its own ceiling", quick, at(60 * MIN, 0, 0, true, { commandAt: null }), { kind: "go" }],
      ["check still preparing past the bound on preparing", quick, at(PREPARE_MS + MIN, 0, 0, true, { commandAt: null }), { kind: "stop", reason: "preparing" }],
      ["check whose setup did nothing for the stall window", result, at(100 * MIN, 0, 46 * MIN, true, { commandAt: null }), { kind: "stop", reason: "stalled" }],
      ["job waiting for its files with no client, inside the lease", result, at(100 * MIN, 200_000, 0, true, { commandAt: null, needsClient: true, ...alone }), { kind: "go" }],
      ["job waiting for its files with no client, past the lease", result, at(100 * MIN, 241_000, 0, true, { commandAt: null, needsClient: true, ...alone }), { kind: "stop", reason: "unclaimed" }],
      ["dev server waiting for its files with no client, past the lease", service, at(100 * MIN, 241_000, 0, true, { commandAt: null, needsClient: true, ...alone }), { kind: "stop", reason: "unclaimed" }],
      ["job waiting for its files from a linked client, however slow", result, at(100 * MIN, 0, 0, true, { commandAt: null, needsClient: true }), { kind: "go" }],
      ["check with no client that waits for nothing of one", result, at(100 * MIN, 99 * MIN, 0, true, alone), { kind: "go" }],
      ["check that listens with no client, idle past ten minutes", result, at(100 * MIN, 50 * MIN, 11 * MIN, true, { listening: true, ...alone }), { kind: "stop", reason: "listening" }],
      ["check that listens with no client and works", result, at(100 * MIN, 50 * MIN, 9 * MIN, true, { listening: true, ...alone }), { kind: "go" }],
      ["check that listens, idle, with a client linked", result, at(100 * MIN, 0, 11 * MIN, true, { listening: true }), { kind: "go" }],
      ["check that listens on nothing, idle, with no client", result, at(100 * MIN, 50 * MIN, 11 * MIN, true, alone), { kind: "go" }],
      ["check that listens with no client, past a stall window shorter than ten minutes", { ...result, stallMs: 5 * MIN }, at(100 * MIN, 50 * MIN, 6 * MIN, true, { listening: true, ...alone }), { kind: "stop", reason: "stalled" }],
      ["dev server that listens, its client silent inside its window", service, at(700 * MIN, 600 * MIN, 600 * MIN, true, { listening: true, ...alone }), { kind: "go" }],
    ];
    expect(rows.map(([name, lifetime, [clock, now]]) => [name, judge(clock, lifetime, now)])).toEqual(rows.map(([name, , , verdict]) => [name, verdict]));
    expect([45 * MIN, 6000, 7 * 24 * 60 * MIN].map(stallCpuMs)).toEqual([54_000, 1000, 12_096_000]);
  });

  it("keeps every frame but output in its journal, and the first and newest output past its limit, across a reopen", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-journal-"));
    dirs.push(dir);
    const journal = openJournal(dir, 8192);
    const out = (i: number): FromBox => ({ t: "out", data: Buffer.from(`line ${String(i).padStart(3, "0")} ${"x".repeat(80)}\n`).toString("base64") });
    journal.append({ t: "phase", phase: "setup", detail: "install" });
    for (let i = 0; i < 200; i++) {
      journal.append(out(i));
      if (i === 100) journal.append({ t: "synced", state: "a".repeat(40) });
    }
    expect(journal.append({ t: "exit", record: { exitCode: 0 } as RunRecord })).toBe(203);
    journal.close();
    const read = openJournal(dir, 8192);
    const entries = [...read.read(0)];
    const frames = entries.map(({ line }) => decodeFromBox(line) as Numbered<FromBox>);
    const lines = frames.flatMap(({ frame }) => (frame.t === "out" ? [Buffer.from(frame.data, "base64").toString().slice(0, 8)] : []));
    expect(frames.filter(({ frame }) => frame.t !== "out").map(({ n, frame }) => [n, frame.t])).toEqual([[1, "phase"], [103, "synced"], [203, "exit"]]);
    expect(lines.slice(0, 2)).toEqual(["line 000", "line 001"]);
    expect(lines.at(-1)).toBe("line 199");
    expect(lines).not.toContain("line 120");
    expect(entries.map(({ n }) => n)).toEqual([...entries.map(({ n }) => n)].sort((a, b) => a - b));
    expect(entries.reduce((sum, { line }, i) => sum + (frames[i]!.frame.t === "out" ? Buffer.byteLength(line) : 0), 0)).toBeLessThanOrEqual(8192);
    expect([...read.read(150)].every(({ n }) => n > 150)).toBe(true);
    const tail = [...read.read(0, 3)].map(({ line }) => decodeFromBox(line) as Numbered<FromBox>);
    expect(tail.flatMap(({ frame }) => (frame.t === "out" ? [Buffer.from(frame.data, "base64").toString().slice(0, 8)] : []))).toEqual(["line 197", "line 198", "line 199"]);
    expect(read.append({ t: "fatal", message: "after" })).toBe(204);
    read.close();
  });

  it("replaces a job by the start of the same check on other files, or of the same dev server script, in one worktree and directory", () => {
    const check: Replacing = { key: "k", cwd: "", script: "check", argv: ["pnpm", "check"], tree: "a".repeat(40), kind: "result" };
    const dev: Replacing = { ...check, script: "dev", argv: ["pnpm", "dev"], kind: "service" };
    const edited = "b".repeat(40);
    const rows: [string, Replacing, Replacing, boolean][] = [
      ["the same check on other files", { ...check, tree: edited }, check, true],
      ["the same check on the same files", check, check, false],
      ["a check in another worktree", { ...check, key: "other", tree: edited }, check, false],
      ["a check in another directory", { ...check, cwd: "packages/b", tree: edited }, check, false],
      ["another command of the same tool", { ...check, script: "quint", argv: ["npx", "quint", "typecheck", "x.qnt"], tree: edited }, { ...check, script: "quint", argv: ["npx", "quint", "verify", "big.qnt"] }, false],
      ["a check and a dev server", { ...check, tree: edited }, { ...check, kind: "service" }, false],
      ["the same dev server, whatever its files", dev, dev, true],
      ["the same dev server script with other arguments", { ...dev, argv: ["pnpm", "dev", "--host"], tree: edited }, dev, true],
      ["a dev server in another directory", { ...dev, cwd: "apps/web" }, dev, false],
      ["another dev server script", { ...dev, script: "storybook", argv: ["pnpm", "storybook"] }, dev, false],
      ["a watched command with no script name and other arguments", { ...dev, script: null, argv: ["serve", "a"] }, { ...dev, script: null, argv: ["serve", "b"] }, false],
    ];
    expect(rows.map(([name, next, job]) => [name, replaces(next, job)])).toEqual(rows.map(([name, , , replaced]) => [name, replaced]));
  });

  it("renews a stay-on command while its job lives and once more when it ends, keeps trying through a renewal that fails or hangs, and reports when that starts and stops", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-stayon-"));
    dirs.push(dir);
    const wait = async (done: () => boolean, what: string) => {
      for (const deadline = Date.now() + 120_000; !done();) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    /** A stay-on command that counts its runs in `ticks`, fails while `failing` exists and hangs while `hanging` does. */
    const renewal = (name: string) => {
      const file = (kind: string) => path.join(dir, `${name}-${kind}`);
      const said: string[] = [];
      let end: () => void = () => undefined;
      const ended = new Promise<void>((resolve) => { end = resolve; });
      const argv = ["sh", "-c", `printf "$BOAT_NO_UPDATE" >> ${file("ticks")}; [ ! -f ${file("hanging")} ] || exec sleep 600; [ ! -f ${file("failing")} ]`];
      const count = () => (fs.existsSync(file("ticks")) ? fs.readFileSync(file("ticks"), "utf8").length : 0);
      return { argv, said, end: () => end(), ended, count, file, report: (by: string, why: string) => { said.push(`${by} ${why}`.trim()); } };
    };

    const failing = renewal("failing");
    const whenFailingOver = keepOn({ argv: failing.argv, everyMs: 100, idleMs: 300 }, failing.ended, failing.report);
    await wait(() => failing.count() >= 3, "three renewals");
    expect(failing.said).toEqual([]);
    fs.writeFileSync(failing.file("failing"), "");
    await wait(() => failing.said.length === 1, "the failure to be reported");
    const failed = failing.count();
    await wait(() => failing.count() >= failed + 3, "renewals to go on while they fail");
    fs.rmSync(failing.file("failing"));
    await wait(() => failing.said.length === 2, "the recovery to be reported");
    expect(failing.said).toEqual(["laptop exit 1", "self"]);
    failing.end();
    await whenFailingOver;
    expect(fs.readFileSync(failing.file("ticks"), "utf8")).toMatch(/^1+$/);

    // A renewal that never answers is stopped and tried again: the loop outlives it.
    const hanging = renewal("hanging");
    fs.writeFileSync(hanging.file("hanging"), "");
    const whenHangingOver = keepOn({ argv: hanging.argv, everyMs: 100, idleMs: 300 }, hanging.ended, hanging.report, 1000);
    await wait(() => hanging.count() >= 3, "three renewals though each one hangs");
    expect(hanging.said[0]).toBe("laptop no answer in 1 s");
    fs.rmSync(hanging.file("hanging"));
    await wait(() => hanging.said.at(-1) === "self", "the recovery to be reported");
    hanging.end();
    await whenHangingOver;

    // With the next renewal ten minutes away, the one more at the end is the only one after the first.
    const last = renewal("last");
    const whenLastOver = keepOn({ argv: last.argv, everyMs: 600_000, idleMs: 1_800_000 }, last.ended, last.report);
    await wait(() => last.count() === 1, "the first renewal");
    await new Promise((resolve) => setTimeout(resolve, 300));
    last.end();
    await whenLastOver;
    expect({ renewals: last.count(), said: last.said }).toEqual({ renewals: 2, said: [] });
  }, 300_000);
});

describe("lock", () => {
  it("lets one process at a time past a lock whose holder died, however many take it over at once", async () => {
    const dead = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolve) => dead.on("close", resolve));
    for (let round = 0; round < 4; round++) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-lock-"));
      dirs.push(dir);
      const lock = path.join(dir, "lock");
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, "pid"), String(dead.pid));
      const inside = JSON.stringify(path.join(dir, "inside"));
      const body = `import fs from "node:fs"; import { withLock } from ${JSON.stringify(path.join(import.meta.dirname, "..", "lock.ts"))};
        await withLock(${JSON.stringify(lock)}, async () => { fs.writeFileSync(${inside}, "", { flag: "wx" }); await new Promise((r) => setTimeout(r, 30)); fs.rmSync(${inside}); });`;
      const codes = await Promise.all(Array.from({ length: 8 }, () => new Promise<number | null>((resolve) => {
        spawn(process.execPath, ["--input-type=module", "-e", body], { stdio: "ignore" }).on("close", resolve);
      })));
      expect({ round, codes }).toEqual({ round, codes: Array(8).fill(0) });
      expect(fs.readdirSync(dir)).toEqual([]);
    }
  }, 60_000);

  it("never takes over a live holder's lock, however long it holds it or its holder waited for it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-lock-"));
    dirs.push(dir);
    const log = path.join(dir, "log");
    const holder = (name: string, ms: number) => spawn(process.execPath, ["--input-type=module", "-e",
      `import fs from "node:fs"; import { withLock } from ${JSON.stringify(path.join(import.meta.dirname, "..", "lock.ts"))};
      await withLock(${JSON.stringify(path.join(dir, "lock"))}, async () => { fs.appendFileSync(${JSON.stringify(log)}, "${name} in\\n"); await new Promise((r) => setTimeout(r, ${ms})); fs.appendFileSync(${JSON.stringify(log)}, "${name} out\\n"); }, 200);`,
    ], { stdio: "ignore" });
    const closed = (child: ReturnType<typeof spawn>) => new Promise((resolve) => child.on("close", resolve));
    const first = holder("a", 2000);
    for (let waited = 0; !fs.existsSync(log) && waited < 60_000; waited += 25) await new Promise((resolve) => setTimeout(resolve, 25));
    // Two wait for longer than the stale time: the one that takes the lock next holds it as taken now, not as old as its wait.
    await Promise.all([closed(first), closed(holder("b", 600)), closed(holder("c", 600))]);
    expect(fs.readFileSync(log, "utf8")).toMatch(/^a in\na out\n(?:b in\nb out\nc in\nc out|c in\nc out\nb in\nb out)\n$/);
  }, 90_000);

  it("never takes over a live holder's lock that looks old because the machine was suspended, while its holder touches it again", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-lock-"));
    dirs.push(dir);
    const lock = path.join(dir, "lock");
    const holder = spawn(process.execPath, ["--input-type=module", "-e",
      `import fs from "node:fs"; import { withLock } from ${JSON.stringify(path.join(import.meta.dirname, "..", "lock.ts"))};
      await withLock(${JSON.stringify(lock)}, async () => { fs.writeFileSync(${JSON.stringify(path.join(dir, "in"))}, ""); await new Promise((r) => setTimeout(r, 6000)); }, 2000);`,
    ], { stdio: "ignore" });
    for (let waited = 0; !fs.existsSync(path.join(dir, "in")) && waited < 60_000; waited += 25) await new Promise((resolve) => setTimeout(resolve, 25));
    const hourAgo = new Date(Date.now() - 3_600_000);
    fs.utimesSync(lock, hourAgo, hourAgo);
    expect(await withLockBy(lock, Date.now() + 3000, () => "ran", "missed", 2000)).toBe("missed");
    await new Promise((resolve) => holder.on("close", resolve));
  }, 60_000);

  it("recovers empty/zero pid locks and preserves a replacement holder's lock on release", async () => {
    for (const corruptPid of ["", "0", "nan"]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-lock-pid-"));
      dirs.push(dir);
      const lock = path.join(dir, "lock");
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, "pid"), corruptPid);
      let entered = false;
      await withLock(lock, () => { entered = true; });
      expect(entered).toBe(true);
      expect(fs.readdirSync(dir)).toEqual([]);
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-lock-owner-"));
    dirs.push(dir);
    const lock = path.join(dir, "lock");
    await withLock(lock, () => {
      fs.writeFileSync(path.join(lock, "owner"), "other-holder");
    });
    expect(fs.existsSync(lock)).toBe(true);
    expect(fs.readFileSync(path.join(lock, "owner"), "utf8")).toBe("other-holder");
  });

  it("takes over a lock another boot of the machine left though a process has its holder's pid, gives a caller with a deadline its turn back when a live holder keeps the lock, and fails on a path that can never be a lock", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-lock-"));
    dirs.push(dir);
    const lock = path.join(dir, "lock");
    const held = (boot?: string) => {
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, "pid"), String(process.pid));
      if (boot !== undefined) fs.writeFileSync(path.join(lock, "boot"), boot);
    };
    held("the boot the image was saved on");
    expect(await withLock(lock, () => "taken over")).toBe("taken over");
    held();
    const began = Date.now();
    expect(await withLockBy(lock, began + 300, () => "ran", "missed")).toBe("missed");
    expect([Date.now() - began < 5_000, fs.readdirSync(dir), fs.readFileSync(path.join(lock, "pid"), "utf8")]).toEqual([true, ["lock"], String(process.pid)]);
    fs.rmSync(lock, { recursive: true });
    expect(await withLockBy(lock, Date.now() + 300, () => "ran", "missed")).toBe("ran");
    fs.writeFileSync(lock, "not a lock");
    await expect(withLock(lock, () => "ran")).rejects.toThrow();
  }, 60_000);

  it("keeps an entry appended while another writer rotates the log it appends to", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-runs-log-"));
    dirs.push(dir);
    const file = path.join(dir, "runs.jsonl"), lock = path.join(dir, "runs-log.lock");
    fs.writeFileSync(file, `${JSON.stringify({ run: "old" })}\n`.repeat(4));
    // A rotation as appendJsonlRotated itself does one: read under the lock, then rename the kept lines over the file.
    let read!: () => void;
    const rotating = new Promise<void>((resolve) => { read = resolve; });
    const rotation = withLock(lock, async () => {
      const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
      read();
      await new Promise((resolve) => setTimeout(resolve, 50));
      writeAtomically(file, lines.slice(-2).join("\n") + "\n");
    });
    await rotating;
    await Promise.all([rotation, appendJsonlRotated(file, { run: "new" }, lock, 1, 10)]);
    expect(fs.readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line).run)).toEqual(["old", "old", "new"]);
  });

  it("still appends the entry exactly once, unlocked, when the lock can never be taken", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-runs-log-"));
    dirs.push(dir);
    const file = path.join(dir, "runs.jsonl"), lock = path.join(dir, "runs-log.lock");
    fs.writeFileSync(lock, "not a lock");
    await appendJsonlRotated(file, { run: "new" }, lock);
    expect(fs.readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line).run)).toEqual(["new"]);
  }, 60_000);

  it("propagates an append failure inside the lock instead of retrying unlocked", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-runs-log-"));
    dirs.push(dir);
    const file = path.join(dir, "runs.jsonl"), lock = path.join(dir, "runs-log.lock");
    // Serializing throws on the first attempt only: an unlocked retry would succeed and land the entry.
    let attempts = 0;
    const entry = { toJSON: () => { if (++attempts === 1) throw new Error("cannot serialize"); return { run: "new" }; } };
    await expect(appendJsonlRotated(file, entry, lock)).rejects.toThrow("cannot serialize");
    expect(attempts).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("providers", () => {
  it("sizes boat sandboxes with headroom over the run limit", () => {
    expect(boatTypeFor(2 * 1024 ** 3, 2)).toBe("small");
    expect(boatTypeFor(8 * 1024 ** 3, 4)).toBe("large");
    expect(boatTypeFor(14 * 1024 ** 3, 8)).toBe("large");
    expect(boatTypeFor(16 * 1024 ** 3, 4)).toBe("xlarge");
    expect(boatTypeFor(64 * 1024 ** 3, 4, "large")).toBe("large");
  });

  it("has a boat box keep itself on for its idle time, renewed at a third of it and every four minutes at least, and leaves an ssh box alone", () => {
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-cache-"));
    dirs.push(cache);
    vi.stubEnv("XDG_CACHE_HOME", cache);
    try {
      const box = { name: "bx_abc123" } as Parameters<ReturnType<typeof boatProvider>["stayOn"]>[0];
      expect(boatProvider("boat", { kind: "boat" }).stayOn(box)).toEqual({ argv: ["boat", "extend", "bx_abc123", "--ttl", "1800"], everyMs: 240_000, idleMs: 1_800_000 });
      expect(boatProvider("boat", { kind: "boat", idleMinutes: 12 }).stayOn(box)).toEqual({ argv: ["boat", "extend", "bx_abc123", "--ttl", "720"], everyMs: 240_000, idleMs: 720_000 });
      expect(sandboxOf({ argv: ["boat", "extend", "bx_abc123", "--ttl", "720"], everyMs: 1, idleMs: 1 })).toBe("bx_abc123");
      expect(sandboxOf({ argv: ["/usr/local/bin/boat", "extend", "bx_abc123"], everyMs: 1, idleMs: 1 })).toBe("bx_abc123");
      expect(sandboxOf({ argv: ["boat", "extend", "self"], everyMs: 1, idleMs: 1 })).toBeUndefined();
      expect(sandboxOf({ argv: ["other", "extend", "bx_abc123"], everyMs: 1, idleMs: 1 })).toBeUndefined();
      expect(providerFor({ defaultProvider: "pool", providers: { pool: { kind: "ssh", boxes: [] } }, homeFiles: [], onUnavailable: "fail" }, null).stayOn(box)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("believes an answer over ssh from a sandbox it renewed within its lifetime, asks boat about an older one, and resumes one boat has stopped though it still answers", async () => {
    const { cache, bin, script } = fakeTools();
    // A sandbox that answers ssh whatever its state, as a stopped one does for minutes, and a boat that resumes it when told to.
    script("ssh", `echo "$*" >> "${bin}/ssh-calls"`);
    script("boat", `echo "$1 $2" >> "${bin}/boat-calls"
[ "$1" != resume ] || : > "${bin}/resumed"
state=stopped; [ ! -f "${bin}/resumed" ] || state=running
echo '{"sandbox":{"id":"bx_1","state":"'$state'","type":"large","sshEndpoint":"box.test:22"}}'`);
    const calls = (tool: "ssh" | "boat") => {
      const file = path.join(bin, `${tool}-calls`);
      const made = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
      fs.rmSync(file, { force: true });
      return made;
    };
    const worktree = { path: "/w", gitDir: "/w/.git", commonDir: "/w/.git", repoKey: "r", key: "k1", origin: null };
    const renewed = (ago: number) => write(cache, "vibestack/remote/boat/k1.json", JSON.stringify({ id: "bx_1", worktree: "/w", host: "box.test", port: 22, extendedAt: Date.now() - ago, type: "large" }));
    vi.stubEnv("XDG_CACHE_HOME", cache);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      const acquire = async () => (await boatProvider("boat", { kind: "boat" }).acquire({ worktree, memoryBytes: 1024 ** 3, cpus: 2, pinned: null })).name;
      renewed(60_000);
      expect([await acquire(), calls("boat")]).toEqual(["bx_1", []]);
      renewed(2 * 60 * 60_000);
      expect(await acquire()).toBe("bx_1");
      expect(calls("boat")).toEqual(expect.arrayContaining(["info bx_1", "resume bx_1"]));
      expect(calls("ssh").some((line) => line.includes("-O exit"))).toBe(true);
      renewed(2 * 60 * 60_000);
      expect([await acquire(), calls("boat")]).toEqual(["bx_1", ["info bx_1"]]);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 120_000);

  it("asks boat again for a minute while this machine has no network, adopts a sandbox a `boat new` that never answered made instead of making a smaller one beside it, and names what boat said", async () => {
    const { cache, bin, script } = fakeTools();
    script("ssh", "exit 0");
    // Offline for the first two questions; a `new` that is killed for taking too long, though its sandbox comes up.
    script("boat", `echo "$1 $2" >> "${bin}/boat-calls"
n=$(($(cat "${bin}/n" 2>/dev/null || echo 0) + 1)); echo $n > "${bin}/n"
if [ $n -le 2 ] && [ ! -f "${bin}/online" ]; then echo '{"error":"could not reach the Boat API at https://boat.dev: tcp connect error","event":"error"}'; exit 1; fi
case "$1" in
  limits) echo '{"machineTypes":[{"type":"default","available":true},{"type":"large","available":true}]}' ;;
  list) if [ -f "${bin}/made" ]; then echo '[{"id":"bx_9","name":"vs w2 k2","state":"running"}]'; else echo '[]'; fi ;;
  new) : > "${bin}/made"; exit 124 ;;
  info) echo '{"sandbox":{"id":"'$2'","state":"running","type":"large","sshEndpoint":"box.test:22"}}' ;;
esac`);
    const calls = () => fs.readFileSync(path.join(bin, "boat-calls"), "utf8").trim().split("\n");
    const want = (name: string, key: string) => ({ worktree: { path: `/${name}`, gitDir: "/w/.git", commonDir: "/w/.git", repoKey: "r", key, origin: null }, memoryBytes: 10 * 1024 ** 3, cpus: 2, pinned: null });
    vi.stubEnv("XDG_CACHE_HOME", cache);
    vi.stubEnv("XDG_CONFIG_HOME", cache);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      const provider = boatProvider("boat", { kind: "boat" });
      write(cache, "vibestack/remote/boat/k1.json", JSON.stringify({ id: "bx_1", worktree: "/w", host: null, port: null, extendedAt: 0, type: "large" }));
      expect((await provider.acquire(want("w", "k1"))).name).toBe("bx_1");
      expect(calls().slice(0, 3)).toEqual(["info bx_1", "info bx_1", "info bx_1"]);

      fs.writeFileSync(path.join(bin, "online"), "");
      fs.rmSync(path.join(bin, "boat-calls"));
      expect((await provider.acquire(want("w2", "k2"))).name).toBe("bx_9");
      expect(calls().filter((call) => call.startsWith("new "))).toHaveLength(1);
      expect(readState<{ id: string }>("boat", "k2")?.id).toBe("bx_9");

      fs.rmSync(path.join(bin, "online"));
      fs.writeFileSync(path.join(bin, "n"), "0");
      await expect(provider.existing(want("w", "k1"), false)).rejects.toThrow(/^boat info: could not reach the Boat API/);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 120_000);

  it("reads boat's JSON and JSON-lines output", () => {
    const lines = '{"event":"creating"}\n{"event":"ready","sandbox":{"id":"sb_1","ip":"2a01::1"}}\n';
    const values = jsonValues(lines);
    expect(findKey(values.find((v) => findKey(v, "event") === "ready"), "id")).toBe("sb_1");
    expect(addressOf({ sandbox: { ip: "1.2.3.4", sshEndpoint: null } })).toEqual({ host: "1.2.3.4", port: null });
    expect(addressOf({ sshEndpoint: "ssh.boat.dev:22042", ip: "2a01::1" })).toEqual({ host: "ssh.boat.dev", port: 22042 });
    expect(addressOf({ sshEndpoint: "[2a01::1]:2201" })).toEqual({ host: "2a01::1", port: 2201 });
  });

  it("names a worktree by its repository and path, reading origin from the repository's config", () => {
    const dir = repo({ "a.txt": "a\n" });
    git(dir, "remote", "add", "origin", "git@github.com:lalalune/vibestack.git");
    const worktree = findWorktree(path.join(dir, "."))!;
    expect(worktree.origin).toBe("git@github.com:lalalune/vibestack.git");
    expect(worktree.repoKey).toMatch(/^lalalune-vibestack-[0-9a-f]{6}$/);
    expect(worktree.path).toBe(fs.realpathSync(dir));
  });

  it("normalizes origins for keys and seeding", () => {
    expect(normalizeOrigin("git@github.com:lalalune/vibestack.git")).toEqual({ key: "github.com/lalalune/vibestack", https: "https://github.com/lalalune/vibestack" });
    expect(normalizeOrigin("https://x-access-token:abc@github.com/a/b.git")).toEqual({ key: "github.com/a/b", https: "https://github.com/a/b" });
    expect(normalizeOrigin("ssh://git@github.com/a/b")).toEqual({ key: "github.com/a/b", https: "https://github.com/a/b" });
  });
});

