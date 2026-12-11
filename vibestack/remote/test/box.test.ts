import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scopeMemory } from "../box.ts";
import { requirementsFor } from "../project.ts";
import { decodeFromBox, encode, isJobKey, lineReader, type FromBox, type Link, type Numbered, type RunRequest, type ToBox } from "../wire.ts";

const BOX = path.join(import.meta.dirname, "..", "box.ts");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(read: () => T | undefined, what: string, ms = 120_000): Promise<T> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(25)) {
    const value = read();
    if (value !== undefined) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Runs `script` on a box whose home is a fresh directory, as the client would, until its exit frame. */
async function runOnBox(script: string, memoryBytes: number) {
  // Unix socket paths are short on macOS: keep the box home under /tmp.
  const home = fs.mkdtempSync("/tmp/vsb-");
  dirs.push(home);
  const src = path.join(home, "src");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: src, encoding: "utf8" }).trim();
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, ".gitignore"), "gen/\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "ignore gen");
  const bare = path.join(home, ".vibestack", "repos", "r.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  git("push", "-q", bare, "HEAD:refs/heads/main");
  const job = "b".repeat(32);
  if (!isJobKey(job)) throw new Error("not a job key");
  const run: RunRequest = {
    agent: "test", repoKey: "r", key: "k", worktree: path.join(home, "wt"), home, cwd: "", origin: null, upstream: null, packs: null,
    state: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"), head: null, delivered: null, argv: ["sh", "-c", script], script: null, env: {},
    needs: { ...requirementsFor([{ setup: [], include: [] }], null), memoryBytes, node: process.versions.node }, job, stayOn: null,
  };
  const child = spawn(process.execPath, [BOX, "run", "big-1", "new"], { env: { ...process.env, HOME: home, VS_LEASE_MS: "5000" }, stdio: ["pipe", "pipe", "pipe"] });
  const lines: (Numbered<FromBox> | Link)[] = [];
  child.stdout.on("data", lineReader((line) => lines.push(decodeFromBox(line))));
  const send = (frame: ToBox | Link, n?: number) => { if (child.stdin.writable) child.stdin.write(encode(frame, n)); };
  const frames = () => lines.filter((line): line is Numbered<FromBox> => "frame" in line).map((line) => line.frame);
  const ping = setInterval(() => send({ t: "ack", n: lines.filter((line) => "frame" in line).length }), 200);
  const closed = new Promise<void>((resolve) => child.on("close", () => { clearInterval(ping); resolve(); }));
  send({ t: "hello", seen: 0, client: "c1" });
  send({ t: "start", run }, 1);
  const exit = await until(() => frames().find((frame) => frame.t === "exit"), "the exit frame");
  clearInterval(ping);
  send({ t: "bye" }, 2);
  await closed;
  const text = (t: "out" | "err") => frames().map((frame) => (frame.t === t ? Buffer.from(frame.data, "base64").toString() : "")).join("");
  const result = frames().find((frame) => frame.t === "result");
  const files = result?.t === "result" ? execFileSync("git", ["ls-tree", "-r", "--name-only", result.result], { cwd: bare, encoding: "utf8" }).split("\n") : [];
  const ports = frames().flatMap((frame) => (frame.t === "port" && frame.open ? [frame.port] : []));
  return { record: exit.t === "exit" ? exit.record : null, out: text("out"), err: text("err"), files, ports };
}

describe("box memory", () => {
  it("reads a scope's peak and the processes the kernel killed in it from its cgroup files, and nothing from files that are gone", () => {
    const events = "low 0\nhigh 3\nmax 7\noom 2\noom_kill 2\noom_group_kill 0\n";
    expect([scopeMemory("12884901888\n", events), scopeMemory("max\n", "oom_kill 0\n"), scopeMemory("", "")])
      .toEqual([{ peak: 12884901888, swapped: 0, oomKills: 2, limitHits: 2, maxHits: 7 }, { peak: 0, swapped: 0, oomKills: 0, limitHits: 0, maxHits: 0 }, { peak: 0, swapped: 0, oomKills: 0, limitHits: 0, maxHits: 0 }]);
    expect(scopeMemory("1\n", "oom 0\noom_kill 3\n")).toEqual({ peak: 1, swapped: 0, oomKills: 3, limitHits: 0, maxHits: 0 });
    // What it compressed past its limit is part of what it wanted; its own limit pressing it back is what `max` counts.
    expect(scopeMemory("1073741824\n", "max 5\noom 0\n", "536870912\n")).toEqual({ peak: 1610612736, swapped: 536870912, oomKills: 0, limitHits: 0, maxHits: 5 });
    // Swapped with no hit of its own limit: the box's pressure took it.
    expect(scopeMemory("1073741824\n", "max 0\noom 0\n", "4096\n").maxHits).toBe(0);
  });

  it("runs a command that asks for more than the box has under a limit below it, records both, and brings gen/ back", async () => {
    const asked = os.totalmem() * 4;
    const { record, out, err, files } = await runOnBox("echo ran; mkdir -p gen; echo x > gen/x.txt", asked);
    expect(out).toBe("ran\n");
    expect(err).toContain(`asks for ${(asked / 1024 ** 3).toFixed(1)} GB`);
    expect(record).toMatchObject({ outcome: "exited", exitCode: 0, requestedBytes: asked, cgroupPeakBytes: expect.any(Number) as number });
    expect(record!.limitBytes).toBeLessThanOrEqual(os.totalmem() * 0.9);
    expect(files).toContain("gen/x.txt");
  }, 300_000);
});

describe("box ports", () => {
  it.runIf(process.platform === "linux")("forwards the port a command that is not a watcher listens on once it has run for a few seconds", async () => {
    const { record, ports } = await runOnBox(`node -e "require('node:net').createServer().listen(0, '127.0.0.1'); setTimeout(() => process.exit(0), 8000)"`, 256 * 1024 ** 2);
    expect(record).toMatchObject({ outcome: "exited", exitCode: 0 });
    expect(ports).toHaveLength(1);
  }, 300_000);
});
