import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import { agentDigest, agentFiles } from "../agent.ts";
import { digest } from "../machine.ts";
import { requirementsFor } from "../project.ts";
import { decodeFromBox, encode, isJobKey, lineReader, type FromBox, type JobKey, type Link, type Numbered, type RunRecord, type RunRequest, type ToBox } from "../wire.ts";

export const dirs: string[] = [];
export function registerCleanup() {
  afterAll(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

export function repo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-test-"));
  dirs.push(dir);
  const run = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  run("init", "-q", "-b", "main");
  run("config", "user.email", "t@example.com");
  run("config", "user.name", "t");
  for (const [file, body] of Object.entries(files)) write(dir, file, body);
  run("add", "-A");
  run("commit", "-q", "-m", "initial");
  return dir;
}

export const write = (dir: string, file: string, body: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), body);
};

export function fakeTools() {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-cache-"));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-bin-"));
  dirs.push(cache, bin);
  const script = (name: string, body: string) => { write(bin, name, `#!/bin/sh\n${body}\n`); fs.chmodSync(path.join(bin, name), 0o755); };
  return { cache, bin, script };
}

export const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8");
export const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
export const opts = { include: ["**/.env"], maxFileBytes: 1024 };
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until<T>(readFn: () => T | undefined, what: string, ms = 120_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = readFn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

export const BOOTSTRAP = path.join(import.meta.dirname, "..", "bootstrap.sh");
export const FAKE_NODE = "9.9.9";
export const hasXz = spawnSync("xz", ["--version"]).status === 0;

export function fakeToolchain(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-tools-"));
  dirs.push(dir);
  const script = (file: string, body: string) => { write(dir, file, body); fs.chmodSync(path.join(dir, file), 0o755); };
  const pnpm = `#!/bin/sh\necho "$*" >> "$HOME/pnpm-calls"\ncase "$1" in -v) echo 10.0.0 ;; install) mkdir -p node_modules ;; esac\n`;
  script(`dist/node-v${FAKE_NODE}/bin/node`, `#!/bin/bash\nif [ "$1" = -v ]; then echo v${FAKE_NODE}; else exec /bin/bash "$@"; fi\n`);
  script(`dist/node-v${FAKE_NODE}/bin/npm`, `#!/usr/bin/env node\nprintf '%s' '${pnpm}' > "$(dirname "$0")/pnpm" && chmod 755 "$(dirname "$0")/pnpm"\n`);
  execFileSync("tar", ["-cJf", path.join(dir, "node.tar.xz"), "-C", path.join(dir, "dist"), `node-v${FAKE_NODE}`]);
  script("bin/curl", `#!/bin/sh\n{ readlink "$HOME/.vibestack/node" || echo none; } >> "$HOME/curl-calls"\ncat "${path.join(dir, "node.tar.xz")}"\n`);
  script("bin/sudo", "#!/bin/sh\nexit 1\n");
  return path.join(dir, "bin");
}

export const jobKey = (seed: string): JobKey => {
  const key = seed.padEnd(32, "0");
  if (!isJobKey(key)) throw new Error(`not a job key: ${key}`);
  return key;
};

export const BOX = path.join(import.meta.dirname, "..", "box.ts");
export const GATE = "n=0; while [ ! -f go ] && [ $n -lt 900 ]; do sleep 0.2; n=$((n+1)); done";
export const isAck = (line: Numbered<FromBox> | Link) => !("frame" in line) && line.t === "ack";

export function boxFor(script: string, setup: string[] = [], files: Record<string, string> = {}) {
  const dir = repo({ "a.txt": "a\n", ...files });
  const home = fs.mkdtempSync("/tmp/vsb-");
  dirs.push(home);
  const bare = path.join(home, ".vibestack", "repos", "r.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  execFileSync("git", ["push", "-q", bare, "HEAD:refs/heads/main"], { cwd: dir });
  const state = git(dir, "rev-parse", "HEAD");
  const request: RunRequest = {
    agent: "test", repoKey: "r", key: "k", worktree: path.join(home, "wt"), home, cwd: "", origin: null, upstream: null, packs: null,
    state, tree: git(dir, "rev-parse", "HEAD^{tree}"), head: null, delivered: null, argv: ["sh", "-c", script], script: null, env: {},
    needs: { ...requirementsFor([{ setup, include: [] }], null), node: process.versions.node }, job: jobKey("0"), stayOn: null,
  };
  const advance = (changed: Record<string, string>) => {
    for (const [file, body] of Object.entries(changed)) write(dir, file, body);
    execFileSync("git", ["commit", "-q", "-a", "-m", "next"], { cwd: dir });
    execFileSync("git", ["push", "-q", bare, "HEAD:refs/heads/main"], { cwd: dir });
    return git(dir, "rev-parse", "HEAD");
  };
  return { dir, home, bare, request, worktree: path.join(home, "wt"), advance };
}

export function link(
  home: string, runId: string, fresh: boolean,
  { acknowledge = true, client = Math.random().toString(36).slice(2), key, env = {} }: { acknowledge?: boolean; client?: string; key?: JobKey; env?: NodeJS.ProcessEnv } = {},
) {
  const child = spawn(process.execPath, [BOX, "run", runId, ...(fresh ? ["new", ...(key ? [key] : [])] : [])], {
    env: { ...process.env, HOME: home, VS_LEASE_MS: "5000", VS_YOUNG_S: "0", VS_PREPARE_RETRY_MS: "0", TURBO_API: undefined, TURBO_TOKEN: undefined, ...env }, stdio: ["pipe", "pipe", "pipe"],
  });
  const outLines: (Numbered<FromBox> | Link)[] = [];
  child.stdout.on("data", lineReader((line) => outLines.push(decodeFromBox(line))));
  child.stdin.on("error", () => undefined);
  const send = (frame: ToBox | Link, n?: number) => { if (child.stdin.writable) child.stdin.write(encode(frame, n)); };
  const hello = (seen: number) => send({ t: "hello", seen, client });
  const frames = () => outLines.filter((line): line is Numbered<FromBox> => "frame" in line);
  let acknowledging = acknowledge;
  const ping = setInterval(() => { if (acknowledging && outLines.some(isAck)) send({ t: "ack", n: frames().at(-1)?.n ?? 0 }); }, 200);
  const fallSilent = () => { acknowledging = false; };
  const closed = new Promise<void>((resolve) => child.on("close", () => { clearInterval(ping); resolve(); }));
  const find = <T extends FromBox["t"]>(t: T) => frames().find((line) => line.frame.t === t);
  return { child, client, lines: outLines, send, hello, frames, find, closed, fallSilent };
}

export async function startRun(home: string, runId: string, request: RunRequest, acknowledge = true, env: NodeJS.ProcessEnv = {}) {
  const first = link(home, runId, true, { acknowledge, key: request.job, env });
  first.hello(0);
  first.send({ t: "start", run: request }, 1);
  if (acknowledge) {
    await until(() => first.lines.find(isAck), "the box's ack");
    first.send({ t: "ack", n: 0 });
  }
  return first;
}

export const text = (frames: readonly Numbered<FromBox>[], stream: "out" | "err" = "out") =>
  frames.map(({ frame }) => (frame.t === stream ? Buffer.from(frame.data, "base64").toString() : "")).join("");

export const records = (home: string): RunRecord[] => {
  const file = path.join(home, ".vibestack", "runs.jsonl");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as RunRecord) : [];
};

export const runsLeft = (home: string) => [
  ...fs.readdirSync(path.join(home, ".vibestack", "runs")).filter((name) => name !== "by-job"),
  ...(fs.existsSync(path.join(home, ".vibestack", "runs", "by-job")) ? fs.readdirSync(path.join(home, ".vibestack", "runs", "by-job")) : []),
];

export const owned = (home: string, runId: string) => fs.existsSync(path.join(home, ".vibestack", "runs", `${runId}.sock`));

export const onBox = (home: string, ...args: string[]): unknown =>
  JSON.parse(execFileSync(process.execPath, [BOX, ...args], { env: { ...process.env, HOME: home, VS_YOUNG_S: "0", VS_PREPARE_RETRY_MS: "0" }, encoding: "utf8" }));

export async function finish(home: string, runId: string, request: RunRequest, env: NodeJS.ProcessEnv = {}) {
  const run = await startRun(home, runId, { ...request, job: jobKey(digest(runId, 32)) }, true, env);
  const exit = await until(() => run.find("exit"), "the exit frame");
  run.send({ t: "bye" }, 2);
  await run.closed;
  const err = text(run.frames(), "err");
  const result = run.find("result")?.frame;
  return {
    record: exit.frame.t === "exit" ? exit.frame.record : null, out: text(run.frames()), err,
    phases: run.frames().flatMap(({ frame }) => (frame.t === "phase" ? [`${frame.phase}: ${frame.detail}`] : [])),
    warm: err.split("\n").filter((line) => line.startsWith("[remote] warm") || line.includes("shared spec results")),
    result: result?.t === "result" ? result : null,
  };
}

export const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []);

export async function withServer(handler: http.RequestListener, body: (apiUrl: string) => Promise<void>) {
  const worker = http.createServer(handler);
  await new Promise<void>((resolve) => worker.listen(0, "127.0.0.1", resolve));
  try {
    await body(`http://127.0.0.1:${(worker.address() as { port: number }).port}`);
  } finally {
    worker.closeAllConnections();
    await new Promise((resolve) => worker.close(resolve));
  }
}

export const POOL = { defaultProvider: "pool", providers: { pool: { kind: "ssh", boxes: [{ name: "b", host: "box.test" }] } }, homeFiles: [] };

export interface LaptopFixtureOptions {
  readonly files: Record<string, string>;
  readonly remote: Record<string, unknown>;
  readonly machine?: Record<string, unknown>;
  readonly box?: string;
  readonly prepared?: boolean;
}

export function laptopFixture({ files, remote, machine = POOL, box = "b", prepared = true }: LaptopFixtureOptions) {
  const laptop = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-laptop-"));
  const home = fs.mkdtempSync("/tmp/vsb-");
  dirs.push(laptop, home);
  const dir = repo({ "a.txt": "a\n", "vibestack.json": JSON.stringify({ remote: { setup: [], provision: [], include: [], node: process.versions.node, ...remote } }), ...files });
  write(dir, ".git/vibestack-remote.json", "{}");
  write(laptop, ".config/vibestack/remote.json", JSON.stringify(machine));
  const agent = agentDigest(agentFiles());
  fs.mkdirSync(path.join(home, ".vibestack", "node", "bin"), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(home, ".vibestack", "node", "bin", "node"));
  if (prepared) {
    for (const file of agentFiles()) write(home, path.join(".vibestack", "agent", agent, path.basename(file)), fs.readFileSync(file, "utf8"));
    write(laptop, path.join(".cache", "vibestack", "remote", "box", `${digest(box)}.json`), JSON.stringify({ agent, homeFiles: digest("") }));
  }
  const startCli = (args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = dir) => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, "..", "cli.ts"), ...args], {
      cwd, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: laptop, XDG_CONFIG_HOME: "", XDG_CACHE_HOME: "", VIBESTACK_REMOTE: "", VIBESTACK_REMOTE_SIDE: undefined, PATH: `${path.join(laptop, "bin")}:${process.env.PATH}`, ...env },
    });
    const said = { out: "", err: "" };
    child.stdout.on("data", (chunk: Buffer) => { said.out += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { said.err += chunk.toString(); });
    return { child, said, code: new Promise<number | null>((resolve) => child.on("close", resolve)) };
  };
  return { laptop, home, dir, startCli };
}

export function laptopFor(files: Record<string, string>, { remote = {}, prepared = true, control = "", before = "", boxEnv = "" }: { remote?: Record<string, unknown>; prepared?: boolean; control?: string; before?: string; boxEnv?: string } = {}) {
  const { laptop, home, dir, startCli } = laptopFixture({ files, remote, prepared });
  write(laptop, "bin/ssh", `#!/bin/sh
unset BOAT_ID
BOX="${home}"
while [ $# -gt 0 ]; do
  case "$1" in
    -O) ${control}
      exit 0 ;;
    -o|-p|-i|-L) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
${before}
cd "${home}" && HOME="${home}" VS_YOUNG_S=0 VS_PREPARE_RETRY_MS=0 ${boxEnv} exec sh -c "$*"
`);
  fs.chmodSync(path.join(laptop, "bin", "ssh"), 0o755);
  const vsr = (...args: string[]) => startCli(["exec", "vsr", ...args]);
  const client = (command: string) => vsr("sh", "-c", command);
  const boxWorktree = () => path.join(home, "vs", fs.readdirSync(path.join(home, "vs"))[0]!);
  return { laptop, home, dir, vsr, client, boxWorktree };
}

export const runOf = (err: string) => /(?:\(run|attached to run) ([\w-]+)/.exec(err)?.[1];

export function laptopWith(remote: Record<string, unknown>, files: Record<string, string> = {}, machine: Record<string, unknown> = POOL, box = "b") {
  const { laptop, home, dir, startCli } = laptopFixture({ files, remote, machine, box });
  const tool = (name: string, body: string) => { write(laptop, `bin/${name}`, `#!/bin/sh\n${body}`); fs.chmodSync(path.join(laptop, "bin", name), 0o755); };
  tool("ssh", `while [ $# -gt 0 ]; do
  case "$1" in
    -O) [ ! -f "$HOME/boat-state" ] || [ -f "$HOME/zombie" ] || grep -q running "$HOME/boat-state"; exit $? ;;
    -o|-p|-i|-L) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
cd "${home}" && HOME="${home}" VS_YOUNG_S=0 VS_PREPARE_RETRY_MS=0 exec sh -c "$*"
`);
  const cli = async (args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = dir) => {
    const run = startCli(args, { VSR_UPLOAD_HISTORY: "", ...env }, cwd);
    return { code: await run.code, ...run.said };
  };
  return { laptop, home, dir, tool, cli, vsr: (args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = dir) => cli(["exec", "vsr", ...args], env, cwd) };
}
