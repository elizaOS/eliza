import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { type BoxFacts } from "../adopt.ts";
import { depotPaths, forgetOldState, gcDepot, openDepot, upkeep } from "../depot.ts";
import { afterRun, debt, describeImage, imageName, imageOf, recordImage, saveDue, saveImage, type ImageDebt, type ImageFacts } from "../image.ts";
import { withLock } from "../lock.ts";
import { loadMachine } from "../machine.ts";
import { emptyLedger, type Ledger, type PackRemote } from "../packs.ts";
import { planSetup, prepare, provisionDue, toolFingerprint, type ProvisionRecord, type SetupRecord } from "../prepare.ts";
import { BOX_NODE, requirementsFor } from "../project.ts";
import { around, harvest, ledgerAfter, pullPool, seedPool } from "../warm.ts";
import { BOOTSTRAP, dirs, FAKE_NODE, fakeToolchain, git, hasXz, jobKey, read, registerCleanup, repo, sleep, until, write } from "./helpers.ts";

registerCleanup();

describe("images", () => {
  const MINUTE = 60_000, HOUR = 60 * MINUTE;
  const now = Date.parse("2026-12-02T12:00:00.000Z");
  const box: BoxFacts = { setup: "s1", provision: "p1", node: "26.13.1", specResults: 2000, depot: "/Users/me/.vibestack-depot" };
  const image = (changed: Partial<ImageFacts> = {}): ImageFacts => ({ name: "vs-r-1", savedAt: new Date(now - HOUR).toISOString(), ...box, ...changed });

  it("calls an image stale when there is none, when it has no facts, when Node, setup or provision differ, when the box holds 500 more spec results or a fifth more, and after three days", () => {
    const fresh: ImageDebt = { kind: "fresh" };
    const stale = (why: Extract<ImageDebt, { kind: "stale" }>["why"]): ImageDebt => ({ kind: "stale", why });
    const table: [ImageFacts | null, BoxFacts, ImageDebt][] = [
      [null, box, stale("none")],
      [image({ savedAt: "", setup: "", provision: "", node: "", specResults: 0 }), box, stale("unknown")],
      [image(), box, fresh],
      [image({ node: "26.12.0" }), box, stale("node")],
      [image({ setup: "s0" }), box, stale("setup")],
      [image({ provision: "p0" }), box, stale("provision")],
      [image({ specResults: 9500 }), { ...box, specResults: 10_000 }, stale("spec")],
      [image({ specResults: 9501 }), { ...box, specResults: 10_000 }, fresh],
      [image({ specResults: 100 }), { ...box, specResults: 121 }, stale("spec")],
      [image({ specResults: 100 }), { ...box, specResults: 120 }, fresh],
      [image({ specResults: 0 }), { ...box, specResults: 0 }, fresh],
      [image({ specResults: 3000 }), box, fresh],
      [image({ savedAt: new Date(now - 72 * HOUR).toISOString() }), box, fresh],
      [image({ savedAt: new Date(now - 72 * HOUR - 1).toISOString() }), box, stale("age")],
    ];
    expect(table.map(([saved, held]) => debt(saved, held, now))).toEqual(table.map(([, , due]) => due));
  });

  it("saves a stale image at most every six hours, and never replaces an image whose depot new boxes can use by one from a box that keeps its depot elsewhere", () => {
    const elsewhere = "/home/user/.vibestack/depot";
    const old = (hours: number, changed: Partial<ImageFacts> = {}) => image({ setup: "s0", savedAt: new Date(now - hours * HOUR).toISOString(), ...changed });
    const table: [ImageFacts | null, BoxFacts, string | null][] = [
      [null, box, "none"],
      [null, { ...box, depot: elsewhere }, "none"],
      [image(), box, null],
      [image({ savedAt: "" }), box, "unknown"],
      [old(5.9), box, null],
      [old(6), box, "setup"],
      [old(80, { setup: box.setup }), box, "age"],
      [old(6), { ...box, depot: elsewhere }, null],
      [old(6, { depot: elsewhere }), box, "setup"],
      [old(6, { depot: elsewhere }), { ...box, depot: elsewhere }, "setup"],
    ];
    expect(table.map(([saved, held]) => saveDue(saved, held, now, "/Users/me"))).toEqual(table.map(([, , why]) => why));
  });

  it("starts a save after a green run when the image is behind, not within an hour of one that started or failed nor within six hours of one that worked; says a failed save once and keeps the image before it; keeps the image a save replaced until the next save removes it", async () => {
    const laptop = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-laptop-"));
    dirs.push(laptop);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(laptop, "config"));
    vi.stubEnv("XDG_CACHE_HOME", path.join(laptop, "cache"));
    const configure = (templates: Record<string, string | ImageFacts>, templateFacts?: Record<string, ImageFacts>) => write(laptop, "config/vibestack/remote.json", JSON.stringify({ defaultProvider: "boat", providers: { boat: { kind: "boat", idleMinutes: 20, templates, templateFacts } } }));
    const other = image({ name: "vs-other" });
    configure({ other });
    const worktree = { path: "/w", gitDir: "/w/.git", commonDir: "/w/.git", repoKey: "r", key: "k", origin: null };
    const held: BoxFacts = { ...box, depot: path.join(os.homedir(), ".vibestack-depot") };
    const more: BoxFacts = { ...held, specResults: held.specResults + 600 };
    const stored: string[] = [];
    const calls: string[] = [];
    let failing = false;
    const provider = {
      name: "boat",
      images: {
        save: (_box: unknown, name: string) => {
          if (failing) return Promise.reject(new Error("boat snapshot: all 10 saved snapshots are in use\nsee boat billing"));
          stored.push(name);
          calls.push(`save ${name}`);
          return Promise.resolve();
        },
        remove: (name: string) => { stored.splice(stored.indexOf(name), 1); calls.push(`remove ${name}`); return Promise.resolve(); },
        list: () => Promise.resolve([...stored]),
      },
    };
    let clock = now;
    let started = 0;
    const greenRun = (facts: BoxFacts) => {
      const said: string[] = [];
      const before = started;
      afterRun({ provider, worktree, facts, say: (text) => said.push(text), now: clock, start: () => { started++; } });
      return { started: started - before, said };
    };
    const target = { name: "bx_1", ssh: { host: "", port: null, user: null, identityFile: null, hostKeyAlias: null, knownHostsFile: null } };
    const save = (facts: BoxFacts | null, force = false) => saveImage({
      provider, worktree, force, now: () => clock, seal: () => Promise.resolve({ box: target, sealed: facts ? { facts, busy: 0 } : { facts: null, busy: 2 } }),
    });
    const recorded = () => imageOf(loadMachine(), "boat", "r");
    const quiet = { started: 0, said: [] };
    try {
      expect(greenRun(held)).toEqual({ started: 1, said: [expect.stringContaining("saving this box as the repository's image in the background (it has none yet)")] });
      clock += 10 * MINUTE;
      expect(greenRun(held)).toEqual(quiet);
      failing = true;
      await expect(save(held)).rejects.toThrow(/all 10 saved snapshots/);
      clock += 10 * MINUTE;
      expect([recorded(), greenRun(held)]).toEqual([null, { started: 0, said: [expect.stringContaining("failed 10m ago: boat snapshot: all 10 saved snapshots are in use. New boxes start from nothing")] }]);
      clock += 10 * MINUTE;
      expect([greenRun(held), describeImage("boat", worktree, clock)]).toEqual([quiet, { line: expect.stringContaining("none yet") as string, failure: expect.stringContaining("failed 20m ago: boat snapshot: all 10") as string }]);
      clock += 41 * MINUTE;
      expect(greenRun(held).started).toBe(1);

      failing = false;
      const first = imageName("r", clock);
      expect(await save(held)).toMatchObject({ kind: "saved", replaced: null, image: { name: first } });
      const firstImage = { name: first, savedAt: new Date(clock).toISOString(), ...held };
      expect(loadMachine().providers.boat).toMatchObject({ templates: { r: first, other: other.name }, templateFacts: { r: firstImage, other } });
      expect([recorded(), stored, imageOf(loadMachine(), "boat", "other"), describeImage("boat", worktree, clock).failure])
        .toEqual([firstImage, [first], other, null]);
      clock += 2 * HOUR;
      expect([greenRun(held), greenRun(more), describeImage("boat", worktree, clock).line]).toEqual([quiet, quiet, expect.stringContaining("saved 2h ago; behind (this box holds 600 more spec results)")]);
      clock += 4 * HOUR + MINUTE;
      expect(greenRun(more)).toEqual({ started: 1, said: [expect.stringContaining("(this box holds 600 more spec results)")] });

      failing = true;
      await expect(save(more)).rejects.toThrow();
      expect([recorded()?.name, stored]).toEqual([first, [first]]);
      failing = false;
      clock += 61 * MINUTE;
      const second = imageName("r", clock);
      expect(await save(more)).toMatchObject({ kind: "saved", replaced: first });
      // The image it replaced is kept until the next save, so a worse new one can be undone.
      expect([recorded(), stored, calls.at(-1)]).toEqual([{ name: second, savedAt: new Date(clock).toISOString(), ...more }, [first, second], `save ${second}`]);
      expect(await save(more)).toEqual({ kind: "fresh", image: recorded() });
      clock += MINUTE;
      expect([await save(more, true), stored, calls.slice(-2)]).toEqual([expect.objectContaining({ kind: "saved", replaced: second }), [second, imageName("r", clock)], [`save ${imageName("r", clock)}`, `remove ${first}`]]);
      expect([await save(null, true), greenRun({ ...more, node: "27.0.0" })]).toEqual([{ kind: "busy", jobs: 2 }, quiet]);

      // An image saved before images had facts is replaced after the next green run, and kept beside the new one.
      configure({ r: "vs-r" }, { r: firstImage });
      stored.splice(0, stored.length, "vs-r");
      clock += 11 * MINUTE;
      expect(greenRun(more)).toEqual({ started: 1, said: [expect.stringContaining("(it was saved by an older vibestack)")] });
      const third = imageName("r", clock);
      expect([await save(more), stored, recorded()?.name]).toEqual([expect.objectContaining({ kind: "saved", replaced: "vs-r" }), ["vs-r", third], third]);

      // Undone by recording the kept image again: the next save removes the one the undo replaced, and keeps the undone one.
      await recordImage("boat", "r", { ...more, name: "vs-r", savedAt: new Date(clock).toISOString() });
      clock += 7 * HOUR;
      const fourth = imageName("r", clock);
      expect([await save(more, true), [...stored].sort()]).toEqual([expect.objectContaining({ kind: "saved", replaced: "vs-r" }), ["vs-r", fourth].sort()]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The real client and box agent, with `boat` and `ssh` replaced by programs for which one directory (and the depot beside it) is every sandbox's disk: a snapshot archives it, and a sandbox made from one starts as that archive.
  it("saves a box as the repository's image after its first green run; a new worktree's sandbox starts from it with the image's spec results and none of its worktrees; a sandbox whose image is gone starts without one and forgets it", async () => {
    const laptop = fs.mkdtempSync("/tmp/vsl-");
    const home = fs.mkdtempSync("/tmp/vsb-");
    dirs.push(laptop, home);
    const made = repo({ "a.txt": "a\n", "vibestack.json": JSON.stringify({ remote: { setup: [], include: [], provision: [], node: process.versions.node } }) });
    const dir = `${made}.My_App.JS`;
    fs.renameSync(made, dir);
    dirs.push(dir);
    write(dir, ".git/vibestack-remote.json", "{}");
    const config = path.join(laptop, ".config", "vibestack", "remote.json");
    write(laptop, ".config/vibestack/remote.json", JSON.stringify({ defaultProvider: "boat", providers: { boat: { kind: "boat" } }, homeFiles: [] }));
    const depot = path.join(laptop, ".vibestack-depot");
    const script = (name: string, body: string) => { write(laptop, `bin/${name}`, body); fs.chmodSync(path.join(laptop, "bin", name), 0o755); };
    script("ssh", `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -O) exit 0 ;;
    -o|-p|-i|-L) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
case "$*" in "bash -s -- "*) cat > /dev/null; exit 0 ;; esac
cd "${home}" && HOME="${home}" exec sh -c "$*"
`);
    script("boat", `#!/bin/sh
state="${laptop}/boat"
mkdir -p "$state/snaps"
echo "$*" >> "$state/calls"
empty() { mkdir -p "${depot}"; find "${home}" "${depot}" -mindepth 1 -maxdepth 1 -exec rm -rf {} +; }
case "$1" in
  limits) echo '{"machineTypes":[{"type":"small","available":true},{"type":"default","available":true},{"type":"large","available":true}]}' ;;
  new)
    from=""
    while [ $# -gt 0 ]; do [ "$1" = --from ] && from="$2"; shift; done
    if [ -n "$from" ]; then
      [ -f "$state/snaps/$from.tar" ] || { echo '{"error":"saved snapshot not found"}'; exit 1; }
      empty
      tar -xf "$state/snaps/$from.tar" -C "${home}" && tar -xf "$state/snaps/$from.depot" -C "${depot}"
    else
      empty
      mkdir -p "${home}/.vibestack/node/bin" && ln -s "${process.execPath}" "${home}/.vibestack/node/bin/node"
    fi
    n=$(($(cat "$state/n" 2>/dev/null || echo 0) + 1))
    echo $n > "$state/n"
    touch "$state/new-bx_$n"
    echo "{\\"event\\":\\"ready\\",\\"id\\":\\"bx_$n\\"}" ;;
  info)
    # As boat does at times, the first question about a sandbox it has just made fails.
    if [ -f "$state/new-$2" ]; then rm -f "$state/new-$2"; echo '{"error":"sandbox not found"}'; exit 1; fi
    echo "{\\"sandbox\\":{\\"id\\":\\"$2\\",\\"state\\":\\"running\\",\\"type\\":\\"large\\",\\"ip\\":\\"127.0.0.1\\"}}" ;;
  snapshot)
    if [ "$2" = rm ]; then rm -f "$state/snaps/$3.tar" "$state/snaps/$3.depot"
    elif ! printf '%s' "$3" | grep -Eq '^[a-z0-9][a-z0-9-]{0,62}$'; then echo '{"error":"Snapshot names are 1-63 lowercase letters, digits, or dashes, starting with a letter or digit."}'; exit 1
    else tar -cf "$state/snaps/$3.depot" -C "${depot}" . && { tar -cf "$state/snaps/$3.tar" -C "${home}" . 2>/dev/null || true; } && touch "$state/snaps/$3.pending"
    fi ;;
  snapshots)
    printf '{"named":['
    sep=""
    for f in "$state"/snaps/*.tar; do
      [ -f "$f" ] || continue
      status=ready
      if [ -f "\${f%.tar}.pending" ]; then status=pending; rm -f "\${f%.tar}.pending"; fi
      printf '%s{"name":"%s","status":"%s"}' "$sep" "$(basename "$f" .tar)" "$status"; sep=","
    done
    echo ']}' ;;
esac
`);
    const client = async (cwd: string, command: string) => {
      const child = spawn(process.execPath, [path.join(import.meta.dirname, "..", "cli.ts"), "exec", "vsr", "sh", "-c", command], {
        cwd, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, HOME: laptop, XDG_CONFIG_HOME: "", XDG_CACHE_HOME: "", VIBESTACK_REMOTE: "", VIBESTACK_REMOTE_SIDE: undefined, PATH: `${path.join(laptop, "bin")}:${process.env.PATH}` },
      });
      let out = "", err = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
      return { code: await new Promise<number | null>((resolve) => child.on("close", resolve)), out, err };
    };
    const boatConfig = () => (JSON.parse(fs.readFileSync(config, "utf8")) as { providers: { boat: { templates?: Record<string, string>; templateFacts?: Record<string, ImageFacts> } } }).providers.boat;
    const recorded = () => Object.values(boatConfig().templateFacts ?? {})[0];
    const boatCalls = () => read(laptop, "boat/calls").split("\n");
    const worktreeAt = (name: string) => { git(dir, "worktree", "add", "-q", "--detach", path.join(laptop, name)); return path.join(laptop, name); };
    const entry = "simulate-0123456789abcdef01234567.json.zst";

    const first = await client(dir, `mkdir -p .spec-cache && echo r > .spec-cache/${entry}`);
    expect(first).toMatchObject({ code: 0, err: expect.stringContaining("saving this box as the repository's image in the background (it has none yet)") as string });
    const saved = await until(recorded, "the image to be recorded");
    expect(saved).toEqual({ name: expect.stringMatching(/^vs-.+-[0-9a-z]+$/) as string, savedAt: expect.any(String) as string, setup: "", provision: "", node: process.versions.node, specResults: 1, depot });
    expect(Object.values(boatConfig().templates ?? {})).toEqual([saved.name]);
    // Recorded once boat lists it ready, not when `boat snapshot` returns.
    const calls = boatCalls();
    expect(calls.slice(calls.indexOf(`snapshot bx_1 ${saved.name}`)).filter((call) => call.startsWith("snapshots ")).length).toBe(2);

    const second = await client(worktreeAt("w2"), `cat .spec-cache/${entry}`);
    expect(second).toMatchObject({ code: 0, out: "r\n", err: expect.stringContaining("box bx_2 started as a copy of bx_1: kept its depot, repositories and tools, removed 1 worktree and its runs") as string });
    expect(second.err).not.toContain("saving this box");
    expect([boatCalls().some((call) => call.startsWith("new ") && call.includes(`--from ${saved.name}`)), fs.readdirSync(path.join(home, "vs")), fs.readdirSync(path.join(home, ".vibestack", "state"))])
      .toEqual([true, [expect.stringMatching(/^w2-/)], [expect.stringMatching(/^w2-/)]]);

    for (const file of fs.readdirSync(path.join(laptop, "boat", "snaps"))) fs.rmSync(path.join(laptop, "boat", "snaps", file));
    const third = await client(worktreeAt("w3"), `test ! -e .spec-cache/${entry} && echo cold`);
    expect(third).toMatchObject({ code: 0, out: "cold\n", err: expect.stringContaining(`the image ${saved.name} no longer exists (saved snapshot not found); starting without one`) as string });
    expect([recorded(), boatConfig().templates]).toEqual([undefined, {}]);
  }, 300_000);
});

describe("depot", () => {
  const step = (command: string, inputs = "i1") => ({ command, inputs });
  const record = (epoch: string, ...steps: SetupRecord["steps"]): SetupRecord => ({ epoch, steps });

  it("keeps the longest matching prefix of the setup steps", () => {
    const wanted = record("e1", step("install"), step("gen"));
    const table: [SetupRecord | null, boolean, number][] = [
      [null, true, 0],
      [record("e1", step("install"), step("gen")), true, 2],
      [record("e1", step("install")), true, 1],
      [record("e1", step("install"), step("gen"), step("old")), true, 2],
      [record("e1", step("install", "i0"), step("gen", "i0")), true, 0],
      [record("e1", step("other"), step("gen")), true, 0],
      [record("e0", step("install"), step("gen")), true, 0],
      [record("e1", step("install"), step("gen")), false, 0],
    ];
    for (const [recorded, installed, keep] of table) {
      expect({ recorded, installed, plan: planSetup(recorded, wanted, installed) }).toEqual({ recorded, installed, plan: { keep, run: wanted.steps.slice(keep) } });
    }
  });

  it("runs provision when its commands, the lockfiles it saw or its tools changed, never because a tool home grew, a tool pruned its own cache or apt upgraded a package", () => {
    const done: ProvisionRecord = { commands: "c1", locks: ["l1", "l0"], tools: [".quint/x", "c/vibestack/programs/.corrupt-1", "dpkg 10 1"], at: "2026-12-01T00:00:00Z" };
    const table: [ProvisionRecord | null, string, string, string[], boolean][] = [
      [null, "c1", "l1", [], true],
      [done, "c1", "l1", [".quint/x"], false],
      [done, "c1", "l0", [".quint/x"], false],
      [done, "c1", "l1", [".cache/vibestack/programs", ".quint/x"], false],
      [done, "c2", "l1", [".quint/x"], true],
      [done, "c1", "l2", [".quint/x"], true],
      [done, "c1", "l1", [], true],
    ];
    for (const [recorded, commands, locks, tools, due] of table) {
      expect({ commands, locks, tools, due: provisionDue(recorded, commands, locks, tools) }).toEqual({ commands, locks, tools, due });
    }
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-home-"));
    dirs.push(home);
    for (const file of ["depot/cache/vibestack/installations/installed-0123456789abcdef01234567.json.zst", "depot/cache/vibestack/dafny/4.11.0/dafny/dafny", "depot/cache/vibestack/programs/.corrupt-1/x", ".quint/rust-evaluator-1/quint_evaluator", ".cache/vibestack/dafny/4.11/dafny"]) write(home, file, "");
    const homes = () => toolFingerprint(path.join(home, "depot", "cache"), home).map((tool) => path.relative(home, tool));
    const held = homes();
    expect(held).toEqual([".quint/rust-evaluator-1", "depot/cache/vibestack/dafny", "depot/cache/vibestack/dafny/4.11.0", "depot/cache/vibestack/installations", "depot/cache/vibestack/programs"]);
    fs.rmSync(path.join(home, "depot/cache/vibestack/installations"), { recursive: true });
    fs.mkdirSync(path.join(home, "depot/cache/vibestack/installations"));
    expect(homes()).toEqual(held);
  });

  it("keeps the depot under the laptop's home when a hard link from it reaches the worktree, else under the box's own until one does", () => {
    const box = fs.mkdtempSync("/tmp/vsd-");
    dirs.push(box);
    const home = path.join(box, "Users", "me");
    const worktree = path.join(home, "src", "wt");
    fs.mkdirSync(worktree, { recursive: true });
    expect(openDepot(home, worktree, path.join(box, "state"))).toEqual({ root: path.join(home, ".vibestack-depot"), store: "linked" });
    write(box, "blocked", "");
    expect(openDepot(path.join(box, "blocked"), worktree, path.join(box, "own"))).toEqual({ root: path.join(box, "own", "depot"), store: "linked" });
    expect(fs.readdirSync(path.dirname(worktree))).toEqual(["wt"]);
    fs.rmSync(path.join(box, "blocked"));
    expect(openDepot(path.join(box, "blocked"), worktree, path.join(box, "own"))).toEqual({ root: path.join(box, "blocked", ".vibestack-depot"), store: "linked" });
  });

  it("forgets pool entries nobody touched and Turbo artifacts nobody hit for long, an artifact aged by the newest of its files, and the oldest past a cap, once a day, and again after a pass that was cut short", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-depot-"));
    dirs.push(root);
    const paths = depotPaths({ root, store: "linked" }, "r");
    const GB = 1024 ** 3;
    const ago = (hours: number) => new Date(Date.now() - hours * 60 * 60_000);
    const put = (dir: string, file: string, bytes: number, age: Date) => {
      write(dir, file, "x");
      fs.truncateSync(path.join(dir, file), bytes);
      fs.utimesSync(path.join(dir, file), age, age);
    };
    put(paths.pool, ".spec-cache/action-old.json.zst", 1, ago(40 * 24));
    put(paths.pool, ".spec-cache/action-new.json.zst", 1, ago(0));
    put(paths.pool, ".spec-cache/action-big.json.zst", 3 * GB, ago(1));
    put(paths.pool, ".spec-cache/action-bigger.json.zst", 3 * GB, ago(2));
    put(paths.pool, "ledger.json", 1, ago(40 * 24));
    put(paths.turbo, "old.tar.zst", 1, ago(40 * 24));
    for (const [name, age] of [["f00d.tar.zst", ago(40 * 24)], ["f00d-meta.json", ago(40 * 24)], ["f00d-manifest.json", ago(0)], ["dead.tar.zst", ago(40 * 24)], ["dead-manifest.json", ago(15 * 24)]] as const) put(paths.turbo, name, 1, age);
    for (const [hours, name] of ["a", "b", "c"].entries()) put(paths.turbo, `${name}.tar.zst`, 3 * GB, ago(hours + 1));
    const left = () => [fs.readdirSync(path.join(paths.pool, ".spec-cache")), fs.readdirSync(paths.turbo), fs.existsSync(paths.ledger)];
    const before = left();
    expect([await gcDepot(root, Date.now(), 0), left()]).toEqual([{ freedBytes: 0, finished: false }, before]);
    expect(await gcDepot(root, Date.now())).toEqual({ freedBytes: 4 + 6 * GB, finished: true });
    expect(left()).toEqual([["action-big.json.zst", "action-new.json.zst"], ["a.tar.zst", "b.tar.zst", "f00d-manifest.json", "f00d-meta.json", "f00d.tar.zst"], true]);
    expect(await gcDepot(root, Date.now())).toBeNull();
  });

  it("releases no gc claim a successor took over while the pass ran", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-depot-claim-"));
    dirs.push(root);
    const pass = gcDepot(root, Date.now());
    // The claim is taken before the pass first awaits; a successor that took
    // a stale claim over replaces its contents meanwhile.
    fs.writeFileSync(path.join(root, "gc-claim"), "successor");
    expect(await pass).toEqual({ freedBytes: 0, finished: true });
    expect(fs.readFileSync(path.join(root, "gc-claim"), "utf8")).toBe("successor");
  });

  it("copies spec results where the depot is on another device, whole and with their times, and takes none back that it forgot", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-copied-"));
    dirs.push(root);
    const paths = depotPaths({ root: path.join(root, "depot"), store: "copied" }, "r");
    const entry = ".spec-cache/action-0123456789abcdef01234567.json.zst";
    const forgotten = ".spec-cache/action-fedcba9876543210fedcba98.json.zst";
    const [one, two] = [path.join(root, "wt1"), path.join(root, "wt2")];
    write(one, entry, "result");
    write(one, forgotten, "old");
    const wholeSecond = (ms: number) => new Date(Math.floor(ms / 1000) * 1000);
    const [longAgo, justNow, used] = [wholeSecond(Date.now() - 40 * 24 * 60 * 60_000), wholeSecond(Date.now() - 5000), wholeSecond(Date.now() + 60_000)];
    fs.utimesSync(path.join(one, forgotten), longAgo, longAgo);
    fs.utimesSync(path.join(one, entry), justNow, justNow);
    const seen = (dir: string) => { const stat = fs.statSync(path.join(dir, entry)); return { text: read(dir, entry), links: stat.nlink, at: stat.mtimeMs }; };
    const made = seen(one);

    expect([await harvest(paths, one, "copied", "rw"), await harvest(paths, one, "copied", "rw")]).toEqual([1, 0]);
    expect([seen(paths.pool), fs.readdirSync(path.join(paths.pool, ".spec-cache"))]).toEqual([made, [path.basename(entry)]]);
    fs.mkdirSync(two);
    expect([seedPool(paths.pool, two, "copied"), seedPool(paths.pool, two, "copied")]).toEqual([1, 0]);
    expect([seen(two), fs.readdirSync(path.join(two, ".spec-cache"))]).toEqual([made, [path.basename(entry)]]);

    fs.utimesSync(path.join(two, entry), used, used);
    expect([await harvest(paths, two, "copied", "rw"), seen(paths.pool).at]).toEqual([0, used.getTime()]);
    expect((JSON.parse(read(paths.pool, "ledger.json")) as Ledger).fresh).toEqual([`.spec-cache/${path.basename(entry)}`]);
  });

  function aroundFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-around-"));
    dirs.push(root);
    const depot = { root: path.join(root, "depot"), store: "linked" } as const;
    const worktree = path.join(root, "wt");
    return { depot, worktree };
  }

  it.concurrent("shares what a command has computed while it still runs, so a run that is killed later loses none of it", async () => {
    const { depot, worktree } = aroundFixture();
    const entry = "action-0123456789abcdef01234567.json.zst";
    let exit: () => void = () => undefined;
    const said: string[] = [];
    const warming = around({ depot, repoKey: "r", worktree, node: BOX_NODE, packs: null, seeded: 0, say: (line) => said.push(line) }, { exited: new Promise<void>((resolve) => { exit = resolve; }) }, 20);
    write(worktree, `.spec-cache/${entry}`, "result");
    await until(() => (fs.existsSync(path.join(depotPaths(depot, "r").pool, ".spec-cache", entry)) ? true : undefined), "the entry to reach the pool", 30_000);
    exit();
    expect(await warming.report).toEqual({ seeded: 0, harvested: 1, pulled: 0, pulledBytes: 0, pushed: 0, pushedBytes: 0, rejected: 0, store: "linked" });
    await warming.shared;
    expect(said).toEqual(["[remote] warm: 0 spec results seeded, 1 new\n"]);
  });

  it.concurrent("says in one line what the pool and the shared store did for a run, what went wrong once however many rounds, of exchanges or of harvests, it went wrong in, and nothing when nothing happened", async () => {
    const { depot, worktree } = aroundFixture();
    const rounds: string[] = [];
    const refusing = http.createServer((req, res) => { rounds.push(req.url ?? ""); res.writeHead(401).end(); });
    await new Promise<void>((resolve) => refusing.listen(0, "127.0.0.1", resolve));
    const packs: PackRemote = { apiUrl: `http://127.0.0.1:${(refusing.address() as { port: number }).port}`, token: "t", mode: "rw" };
    const during = async (shared: PackRemote | null, work: () => void, roundsMs = 0) => {
      let exit: () => void = () => undefined;
      const said: string[] = [];
      const before = rounds.length;
      const warming = around({ depot, repoKey: "r", worktree, node: BOX_NODE, packs: shared, seeded: 0, say: (line) => said.push(line) }, { exited: new Promise<void>((resolve) => { exit = resolve; }) }, 1_000);
      work();
      if (shared) await until(() => (rounds.length - before >= 2 ? true : undefined), "two rounds with the store", 30_000);
      await sleep(roundsMs);
      exit();
      await warming.report;
      await warming.shared;
      return said;
    };
    try {
      expect(await during(null, () => undefined)).toEqual([]);
      expect(await during(packs, () => write(worktree, ".spec-cache/action-0123456789abcdef01234567.json.zst", "result")))
        .toEqual(["[remote] warm: 0 spec results seeded, 1 new; the cache turned this box's token away (HTTP 401)\n"]);
      expect(await during(packs, () => undefined)).toEqual(["[remote] warm: the cache turned this box's token away (HTTP 401)\n"]);
      // A pool it cannot write to: every harvest round fails, and the run hears it once.
      const pool = path.join(depotPaths(depot, "r").pool, ".spec-cache");
      fs.rmSync(pool, { recursive: true, force: true });
      fs.writeFileSync(pool, "not a directory");
      expect(await during(null, () => undefined, 3500)).toEqual([expect.stringMatching(/^\[remote\] warm: failed: [^\n]*\n$/)]);
    } finally {
      refusing.closeAllConnections();
      await new Promise((resolve) => refusing.close(resolve));
    }
  }, 120_000);

  it("lists a result for other boxes only while a run may publish, once however often it is made again, the pool's recent ones once on a box upgraded from an older ledger, and learns which format a directory's cache.ts writes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-fresh-"));
    dirs.push(root);
    const paths = depotPaths({ root: path.join(root, "depot"), store: "linked" }, "r");
    const worktree = path.join(root, "wt");
    const ledger = () => (fs.existsSync(paths.ledger) ? JSON.parse(read(paths.pool, "ledger.json")) as Ledger : null);
    const entry = (hex: string) => `.spec-cache/action-${hex.repeat(24)}.json.zst`;
    let clock = Date.now() - 60_000;
    const make = (file: string, body: Buffer) => {
      fs.mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
      fs.writeFileSync(path.join(worktree, `${file}.new`), body);
      fs.renameSync(path.join(worktree, `${file}.new`), path.join(worktree, file));
      const at = new Date(clock += 2000);
      fs.utimesSync(path.join(worktree, file), at, at);
    };
    make(entry("a"), zstdCompressSync(JSON.stringify({ plain: 1 })));
    expect([await harvest(paths, worktree, "linked", null), ledger()]).toEqual([1, null]);
    make(entry("b"), zstdCompressSync(JSON.stringify({ plain: 2 })));
    expect([await harvest(paths, worktree, "linked", "r"), ledger()]).toEqual([1, { ...emptyLedger, reads: { ".spec-cache": "plain" } }]);
    const keyed = (value: number) => zstdCompressSync(`${JSON.stringify({ stage: "action", parts: {} })}\n${JSON.stringify({ keyed: value })}`);
    make(entry("c"), keyed(1));
    expect([await harvest(paths, worktree, "linked", "rw"), await harvest(paths, worktree, "linked", "rw")]).toEqual([1, 0]);
    make(entry("c"), keyed(1234));
    expect([await harvest(paths, worktree, "linked", "rw"), ledger()]).toEqual([1, { ...emptyLedger, fresh: [entry("c")], reads: { ".spec-cache": "keyed" } }]);
    // A box upgraded from a ledger of an older format holds its pool already: it lists the pool's recent entries once.
    fs.writeFileSync(paths.ledger, JSON.stringify({ imported: {}, published: [] }));
    const listed = async () => [await harvest(paths, worktree, "linked", "rw"), [...(ledger()?.fresh ?? [])].sort()];
    expect(await listed()).toEqual([0, [entry("a"), entry("b"), entry("c")]]);
    expect(await listed()).toEqual([0, [entry("a"), entry("b"), entry("c")]]);
  });

  it.concurrent("is done pulling from the shared store by its deadline though another run holds the exchange, and at once when the run is cancelled", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-pull-"));
    dirs.push(root);
    const depot = { root: path.join(root, "depot"), store: "linked" } as const;
    const want = { depot, repoKey: "r", node: BOX_NODE, packs: { apiUrl: "http://127.0.0.1:9", token: "t", mode: "rw" } as const };
    const nothing = { pulled: 0, pulledBytes: 0, pushed: 0, pushedBytes: 0, rejected: 0, landed: 0, merged: 0, trouble: null };
    let release: () => void = () => undefined;
    const other = withLock(`${depotPaths(depot, "r").ledger}.exchange`, () => new Promise<void>((resolve) => { release = resolve; }));
    await until(() => (fs.existsSync(`${depotPaths(depot, "r").ledger}.exchange`) ? true : undefined), "the other run's exchange to begin");
    const began = Date.now();
    expect([await pullPool(want, new Promise(() => undefined), 300), Date.now() - began < 5_000]).toEqual([nothing, true]);
    const cancelledAt = Date.now();
    expect([await pullPool(want, Promise.resolve(), 1_200), Date.now() - cancelledAt < 800]).toEqual([nothing, true]);
    await sleep(Math.max(0, cancelledAt + 1_500 - Date.now()));
    release();
    await other;
  }, 60_000);

  it("clears what a box upgraded from before the depot still holds, the old pnpm store only on a sandbox and once no worktree was installed from it, and prunes the depot's store weekly, never while another job is live or where the store is copied", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-old-"));
    dirs.push(home);
    const state = path.join(home, ".vibestack");
    const worktree = path.join(home, "wt");
    const oldStore = path.join(home, ".local", "share", "pnpm", "store");
    write(state, "state/k/owned", worktree);
    for (const file of ["state/k/setup", "state/k/setup.json", "provisioned/r-0123456789abcdef"]) write(state, file, "x");
    write(oldStore, "v10/files/00/a", "x");
    write(home, ".local/share/pnpm/global-bin", "x");
    write(worktree, "node_modules/.modules.yaml", `layoutVersion: 5\nstoreDir: ${home}/.vibestack-depot/pnpm-store/v10\n`);
    write(worktree, "tools/vibestack/node_modules/.modules.yaml", `storeDir: ${oldStore}/v10\n`);
    const held = () => ["state/k/setup", "state/k/setup.json", "state/k/owned", "provisioned"].filter((file) => fs.existsSync(path.join(state, file)))
      .concat(fs.readdirSync(path.join(home, ".local", "share", "pnpm")));
    forgetOldState(home, state, true);
    expect(held()).toEqual(["state/k/setup.json", "state/k/owned", "global-bin", "store"]);
    write(worktree, "tools/vibestack/node_modules/.modules.yaml", `storeDir: ${home}/.vibestack-depot/pnpm-store/v10\n`);
    // On a VM over ssh the store may be its user's own: it stays.
    forgetOldState(home, state, false);
    expect(held()).toEqual(["state/k/setup.json", "state/k/owned", "global-bin", "store"]);
    forgetOldState(home, state, true);
    expect(held()).toEqual(["state/k/setup.json", "state/k/owned", "global-bin"]);

    const depot = { root: path.join(home, ".vibestack-depot"), store: "linked" } as const;
    write(depot.root, "pnpm-store/v10/files/00/a", "x");
    write(home, "bin/pnpm", `#!/bin/sh\necho "$* in $npm_config_store_dir" >> ${home}/pnpm-calls\n`);
    fs.chmodSync(path.join(home, "bin/pnpm"), 0o755);
    const env = { ...process.env, PATH: `${home}/bin:${process.env.PATH}`, npm_config_store_dir: depotPaths(depot, "r").store };
    const aWeekOn = () => { const at = new Date(Date.now() - 8 * 24 * 60 * 60_000); fs.utimesSync(path.join(depot.root, "pnpm-store-pruned"), at, at); };
    const calls = () => (fs.existsSync(path.join(home, "pnpm-calls")) ? fs.readFileSync(path.join(home, "pnpm-calls"), "utf8").trim().split("\n") : []);
    const pruned = async (changed: Partial<Parameters<typeof upkeep>[0]> = {}) => {
      await upkeep({ depot, repoKey: "r", home, state, alone: () => true, env, ...changed });
      return calls().length;
    };
    expect(await pruned()).toBe(0);
    aWeekOn();
    expect([await pruned({ alone: () => false }), await pruned({ depot: { ...depot, store: "copied" } })]).toEqual([0, 0]);
    expect([await pruned(), await pruned()]).toEqual([1, 1]);
    expect(calls()).toEqual([`store prune in ${depotPaths(depot, "r").store}`]);
  }, 60_000);

  it("keeps the ledger an exchange returned, with the results harvested and the formats learned while it ran", () => {
    const ref = (sha256: string) => ({ sha256, bytes: 1, entries: 1, at: "2026-12-01T00:00:00Z", format: "keyed" as const });
    const before: Ledger = { box: "image", imported: { old: "2026-10-01T00:00:00Z", kept: "2026-12-01T00:00:00Z" }, published: [ref("a"), ref("b")], fresh: ["s/sent", "s/left"], reads: {} };
    const returned: Ledger = { box: "bx_1", imported: { kept: "2026-12-01T00:00:00Z", a: "2026-12-02T00:00:00Z" }, published: [ref("b"), ref("c")], fresh: ["s/left", "s/recalled"], reads: {} };
    const now: Ledger = { ...before, fresh: ["s/sent", "s/left", "s/harvested"], reads: { s: "plain" } };
    expect(ledgerAfter(before, returned, now)).toEqual({ box: "bx_1", imported: returned.imported, published: returned.published, fresh: ["s/left", "s/recalled", "s/harvested"], reads: { s: "plain" } });
    expect(ledgerAfter(emptyLedger, emptyLedger, emptyLedger)).toEqual(emptyLedger);
  });

  it.skipIf(!hasXz)("moves a box to another Node without taking the running one away, and installs nothing twice", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-boot-"));
    dirs.push(home);
    const state = path.join(home, ".vibestack");
    write(state, "node/bin/node", "#!/bin/sh\necho v9.9.8\n");
    write(state, "node/bin/pnpm", "#!/bin/sh\n");
    fs.chmodSync(path.join(state, "node/bin/node"), 0o755);
    const env = { ...process.env, HOME: home, PATH: `${fakeToolchain()}:${process.env.PATH}` };
    const bootstrap = () => spawnSync("bash", [BOOTSTRAP, `v${FAKE_NODE}`, home], { env, encoding: "utf8" });
    const box = () => ({
      runsOn: fs.readlinkSync(path.join(state, "node")),
      whole: [`node-${FAKE_NODE}/bin/node`, `node-${FAKE_NODE}/bin/pnpm`, "node-9.9.8/bin/node"].every((file) => fs.existsSync(path.join(state, file))),
      strays: fs.readdirSync(state).filter((name) => /\.(?:part|next|replaced)-/.test(name)),
      downloads: fs.readFileSync(path.join(home, "curl-calls"), "utf8"),
    });
    const first = bootstrap();
    expect({ status: first.status, out: first.stdout, stderr: first.status === 0 ? "" : first.stderr }).toEqual({ status: 0, out: "ok\n", stderr: "" });
    const after = box();
    expect(after).toEqual({ runsOn: `node-${FAKE_NODE}`, whole: true, strays: [], downloads: "node-9.9.8\n" });
    expect([bootstrap().status, box()]).toEqual([0, after]);
  }, 120_000);

  it("retries a failed provision or start step on a young box using VS_PREPARE_RETRY_MS", async () => {
    const dir = repo({ "a.txt": "a\n" });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-patient-"));
    dirs.push(home);
    const depot = openDepot(home, dir, path.join(home, ".vibestack"));
    const stateDir = path.join(home, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    let attempts = 0;
    let restoredCalls = 0;
    const said: string[] = [];
    const prevRetry = process.env.VS_PREPARE_RETRY_MS;
    const prevYoung = process.env.VS_YOUNG_S;
    process.env.VS_PREPARE_RETRY_MS = "10";
    process.env.VS_YOUNG_S = "900";
    try {
      const request = {
        agent: "test", repoKey: "r", key: "k", worktree: dir, home, cwd: "", origin: null, upstream: null, packs: null,
        state: git(dir, "rev-parse", "HEAD"), tree: git(dir, "rev-parse", "HEAD^{tree}"), head: null, delivered: null,
        argv: ["true"], script: null, env: {}, job: jobKey("0"), stayOn: null,
        needs: { ...requirementsFor([{ setup: [], provision: ["flaky-provision"], start: [], include: [] }], null), node: process.versions.node },
      };
      const failed = await prepare({
        run: request, worktree: dir, stateDir, depot, boot: "boot-1",
        shell: () => Promise.resolve(++attempts < 3 ? 7 : 0),
        phase: () => undefined,
        say: (line) => { said.push(line); },
        stopped: () => false,
        restored: () => { restoredCalls++; return Promise.resolve(); },
        uptime: () => 45,
      });
      expect(failed).toBeNull();
      expect(attempts).toBe(3);
      expect(restoredCalls).toBe(2);
      expect(said).toHaveLength(2);
      expect(said[0]).toContain("provision step failed with exit 7 while the box started minutes ago");
    } finally {
      if (prevRetry === undefined) delete process.env.VS_PREPARE_RETRY_MS; else process.env.VS_PREPARE_RETRY_MS = prevRetry;
      if (prevYoung === undefined) delete process.env.VS_YOUNG_S; else process.env.VS_YOUNG_S = prevYoung;
    }
  });
});
