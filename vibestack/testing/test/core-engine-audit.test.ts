import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { collectGarbage } from "../../cache.ts";
import { dafnyFastStamps } from "../../gen-fast.ts";
import { plain } from "../../gen/kinds.ts";
import { printer } from "../../gen/print.ts";
import { checkSecrets } from "../../gen/secrecy.ts";
import { typeWalks } from "../../gen/types.ts";
import { effectAdapter } from "../../gen/vibe.ts";
import { stampsMatchRestored } from "../../installed.ts";
import {
  admitsNow,
  isPidAlive,
  limitedLevels,
  type LeaseRecord,
  marginAt,
  parseProcStatus,
  placeOf,
  pollDelay,
  STALE_WAITER_MS,
  startTimeOf,
  subtreeMemory,
  taskKey,
  treeMemory,
  tryLock,
  withPreload,
  withoutPreload,
  writeWhole,
} from "../../memory.ts";
import { codeOf, expandListHelpers } from "../../parse.ts";
import { isolatedCopies, readVerdict } from "../../prove.ts";
import { defines } from "../../review.ts";
import { quoteCmdArg } from "../../run.ts";
import { parseStamps } from "../../toolchain.ts";
import { checkVerifiedSource } from "../../units.ts";

function withTempDir<T>(prefix: string, run: (dir: string) => T): T {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  try {
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("memory & process safety", () => {
  it("rejects non-positive and non-integer PIDs in isPidAlive", () => {
    expect(isPidAlive(0)).toBe(false);
    expect(isPidAlive(-1)).toBe(false);
    expect(isPidAlive(Number.NaN)).toBe(false);
    expect(isPidAlive(1.5)).toBe(false);
    expect(isPidAlive(process.pid)).toBe(true);
  });

  it("normalizes cgroup root trailing slash in limitedLevels", () => {
    const files: Record<string, string> = {
      "/sys/fs/cgroup/memory.max": "4294967296\n",
      "/sys/fs/cgroup/child/memory.max": "max\n",
    };
    const readFile = (file: string) => files[file];
    const fromRoot = limitedLevels("0::/\n", readFile);
    const fromChild = limitedLevels("0::/child\n", readFile);
    expect(fromRoot).toEqual([{ dir: "/sys/fs/cgroup", limit: 4294967296 }]);
    expect(fromChild).toEqual([{ dir: "/sys/fs/cgroup", limit: 4294967296 }]);
  });

  it("parses Linux /proc/<pid>/status VmRSS independent of page size", () => {
    const status = [
      "Name:\tnode",
      "State:\tS (sleeping)",
      "Pid:\t4242",
      "PPid:\t1000",
      "VmSize:\t500000 kB",
      "VmRSS:\t65536 kB",
    ].join("\n");
    expect(parseProcStatus(status)).toEqual({ ppid: 1000, rss: 65536 * 1024, swap: 0 });
    expect(parseProcStatus(`${status}\nVmSwap:\t1024 kB`)).toEqual({ ppid: 1000, rss: 65536 * 1024, swap: 1024 * 1024 });
    expect(parseProcStatus("Name:\tzombie\nPPid:\t1\n")).toEqual({ ppid: 1, rss: 0, swap: 0 });
    expect(parseProcStatus("Name:\tcorrupt\n")).toBeUndefined();
  });

  it("handles cyclic process parent graphs in treeMemory without looping", () => {
    const table = new Map([
      [10, { ppid: 20, rss: 100, swap: 5 }],
      [20, { ppid: 10, rss: 200, swap: 25 }],
      [30, { ppid: 20, rss: 300, swap: 50 }],
    ]);
    expect(treeMemory(10, table, new Set())).toEqual({ resident: 600, own: 680 });
    expect(treeMemory(10, table, new Set([20]))).toEqual({ resident: 600, own: 105 });
    expect(treeMemory(999, table, new Set())).toEqual({ resident: 0, own: 0 });
  });

  describe("admitsNow", () => {
    const GB = 1024 ** 3;
    const scope = "/sys/fs/cgroup/vs.slice/vs-a.scope";
    const other = "/sys/fs/cgroup/vs.slice/vs-b.scope";
    const levels = (scopeRoom: number, sliceRoom = 100 * GB) => [
      { dir: scope, limit: 14 * GB, room: scopeRoom },
      { dir: "/sys/fs/cgroup/vs.slice", limit: 14 * GB, room: sliceRoom },
    ];
    const lease = (file: string, fields: Partial<LeaseRecord>): LeaseRecord & { file: string } => ({
      owner: 1, started: "1", boot: "b", key: file, estimate: 2 * GB, cgroup: scope, chain: [1], since: 0, file, ...fields,
    });
    const me = { estimate: 2 * GB, chain: [500, 400, 1], since: 10, file: "me" };

    it("starts the first program of a run whatever it is expected to take", () => {
      expect(admitsNow({ ...me, estimate: 50 * GB }, [], levels(1 * GB), 10)).toBe(true);
    });

    it("counts what a running program may still grow by, beside the margin", () => {
      const running = [lease("a", { pid: 7, chain: [7, 1], estimate: 6 * GB, rss: 2 * GB })];
      const needed = me.estimate + 4 * GB + marginAt(14 * GB);
      expect(admitsNow(me, running, levels(needed), 10)).toBe(true);
      expect(admitsNow(me, running, levels(needed - 1), 10)).toBe(false);
    });

    it("leaves out a lease that holds mine, and accounts a task by the leases within it", () => {
      const task = lease("task", { pid: 400, chain: [400, 1], estimate: 10 * GB, rss: 1 * GB });
      expect(admitsNow(me, [task], levels(1 * GB), 10)).toBe(true);
      const sibling = lease("sibling", { pid: 900, chain: [800, 1], estimate: 10 * GB, rss: 0 });
      const program = lease("program", { pid: 901, chain: [850, 900, 1], estimate: 3 * GB, rss: 1 * GB });
      const room = me.estimate + 2 * GB + marginAt(14 * GB);
      expect(admitsNow(me, [sibling, program], levels(room), 10)).toBe(true);
      expect(admitsNow(me, [sibling, program], levels(room - 1), 10)).toBe(false);
    });

    it("does not count a task whose only program within it is waiting, and keeps room for that program", () => {
      const task = lease("task", { pid: 900, chain: [900, 1], estimate: 10 * GB, rss: 1 * GB });
      const blocked = lease("blocked", { chain: [950, 900, 1], since: 20, waiting: true, seen: 10 });
      const room = me.estimate + blocked.estimate + marginAt(14 * GB);
      expect(admitsNow(me, [task, blocked], levels(room), 10)).toBe(true);
      expect(admitsNow(me, [task, blocked], levels(room - 1), 10)).toBe(false);
    });

    // A test that starts a run of its own inside a turbo task: tasks that asked before it must not hold it, or the test times out.
    it("lets a program an admitted task waits on go before tasks not started, and still asks it to fit", () => {
      const task = lease("task", { pid: 400, chain: [400, 1], estimate: 10 * GB, rss: 1 * GB });
      const queued = lease("queued", { estimate: 8 * GB, since: 5, waiting: true, seen: 10, chain: [600, 1] });
      const sibling = lease("sibling", { pid: 7, chain: [7, 1], estimate: 3 * GB, rss: 1 * GB });
      const room = me.estimate + 2 * GB + marginAt(14 * GB);
      expect(admitsNow(me, [task, queued, sibling], levels(room), 10)).toBe(true);
      expect(admitsNow(me, [task, queued, sibling], levels(room - 1), 10)).toBe(false);
      expect(admitsNow(me, [task, queued, sibling], levels(-1 * GB), 10)).toBe(false);
      expect(admitsNow(me, [task, queued], levels(-1 * GB), 10)).toBe(true);
    });

    it("makes programs not inside admitted ones keep room for the first that is, and for the oldest of their own", () => {
      const task = lease("task", { pid: 400, chain: [400, 1], estimate: 10 * GB, rss: 1 * GB });
      const nested = lease("nested", { chain: [500, 400, 1], since: 15, waiting: true, seen: 10, estimate: 2 * GB });
      const big = lease("big", { estimate: 8 * GB, since: 5, waiting: true, seen: 10, chain: [600, 1] });
      const sibling = lease("sibling", { pid: 7, chain: [7, 1], estimate: 3 * GB, rss: 1 * GB });
      const older = { estimate: 1 * GB, chain: [700, 1], since: 1, file: "older" };
      const later = { ...older, since: 20, file: "later" };
      const forNested = 1 * GB + 2 * GB + nested.estimate + marginAt(14 * GB);
      expect(admitsNow(older, [task, nested, sibling], levels(forNested), 10)).toBe(true);
      expect(admitsNow(older, [task, nested, sibling], levels(forNested - 1), 10)).toBe(false);
      expect(admitsNow(later, [big, task, nested, sibling], levels(forNested), 10)).toBe(false);
      expect(admitsNow(later, [big, task, nested, sibling], levels(forNested + big.estimate), 10)).toBe(true);
      expect(admitsNow(later, [big, task, nested, sibling], levels(forNested + big.estimate - 1), 10)).toBe(false);
    });

    // A program deeper in another task does not pass one that asked first: each test's own run is what its task waits on.
    it("orders programs inside admitted ones by when they asked, however deep, and keeps room only for the first of each kind", () => {
      const task = lease("task", { pid: 400, chain: [400, 1], estimate: 10 * GB, rss: 6 * GB });
      const shallow = lease("shallow", { chain: [470, 400, 1], since: 1, waiting: true, seen: 10, estimate: 2 * GB });
      const other = lease("other", { pid: 410, chain: [410, 1], estimate: 10 * GB, rss: 1 * GB });
      const check = lease("check", { pid: 450, chain: [450, 410, 1], estimate: 4 * GB, rss: 4 * GB });
      const deep = lease("deep", { chain: [460, 450, 410, 1], since: 100, waiting: true, seen: 10, estimate: 3 * GB });
      const all = [task, shallow, other, check, deep];
      const fits = (bytes: number) => levels(bytes + marginAt(14 * GB));
      expect(admitsNow(shallow, all, fits(shallow.estimate), 10)).toBe(true);
      expect(admitsNow(deep, all, fits(deep.estimate + shallow.estimate), 10)).toBe(true);
      expect(admitsNow(deep, all, fits(deep.estimate + shallow.estimate - 1), 10)).toBe(false);
      const outside = { estimate: 1 * GB, chain: [700, 1], since: 200, file: "outside" };
      expect(admitsNow(outside, all, fits(outside.estimate + shallow.estimate), 10)).toBe(true);
      expect(admitsNow(outside, all, fits(outside.estimate + shallow.estimate - 1), 10)).toBe(false);
      const queued = lease("queued", { chain: [710, 1], since: 150, waiting: true, seen: 10, estimate: 5 * GB });
      const queuedLater = lease("queued-later", { chain: [720, 1], since: 160, waiting: true, seen: 10, estimate: 5 * GB });
      expect(admitsNow(outside, [...all, queued, queuedLater], fits(outside.estimate + shallow.estimate + queued.estimate), 10)).toBe(true);
      expect(admitsNow(outside, [...all, queued, queuedLater], fits(outside.estimate + shallow.estimate + queued.estimate - 1), 10)).toBe(false);
    });

    it("keeps room for the program that has waited longest, and lets it go first when nothing runs", () => {
      const head = lease("head", { estimate: 8 * GB, since: 5, waiting: true, seen: 10, chain: [600, 1] });
      expect(admitsNow(me, [head], levels(100 * GB), 10)).toBe(true);
      const running = lease("a", { pid: 7, chain: [7, 1], estimate: 1 * GB, rss: 1 * GB });
      expect(admitsNow(me, [head, running], levels(me.estimate + 8 * GB + marginAt(14 * GB)), 10)).toBe(true);
      expect(admitsNow(me, [head, running], levels(me.estimate + 8 * GB), 10)).toBe(false);
      expect(admitsNow(me, [head], levels(1 * GB), 10)).toBe(false);
      expect(admitsNow({ ...me, since: 1 }, [head], levels(1 * GB), 10)).toBe(true);
    });

    it("forgets a waiter that stopped asking", () => {
      const stuck = lease("stuck", { estimate: 8 * GB, since: 5, waiting: true, seen: 5, chain: [600, 1] });
      expect(admitsNow(me, [stuck], levels(1 * GB), 5 + STALE_WAITER_MS + 1)).toBe(true);
    });

    it("counts another run's programs only at the levels they share with mine", () => {
      const theirs = lease("theirs", { pid: 7, chain: [7, 1], cgroup: other, estimate: 6 * GB, rss: 0 });
      expect(admitsNow(me, [theirs], levels(1 * GB, 100 * GB), 10)).toBe(true);
      expect(admitsNow(me, [theirs], levels(1 * GB, 1 * GB), 10)).toBe(false);
      const mine = lease("mine", { pid: 8, chain: [8, 1], estimate: 1 * GB, rss: 1 * GB });
      const scopeRoom = me.estimate + marginAt(14 * GB);
      expect(admitsNow(me, [theirs, mine], levels(scopeRoom, scopeRoom + 6 * GB), 10)).toBe(true);
      expect(admitsNow(me, [theirs, mine], levels(scopeRoom, scopeRoom + 6 * GB - 1), 10)).toBe(false);
    });
  });

  it("measures a tree along each thread's children, and backs off waiters", () => {
    const files: Record<string, string> = {
      "/proc/10/status": "PPid:\t1\nVmRSS:\t100 kB\n",
      "/proc/10/task/10/children": "20 30 ",
      "/proc/10/task/11/children": "40",
      "/proc/20/status": "PPid:\t10\nVmRSS:\t200 kB\n",
      "/proc/20/task/20/children": "",
      "/proc/30/status": "PPid:\t10\nVmRSS:\t300 kB\n",
      "/proc/40/status": "PPid:\t10\nVmRSS:\t400 kB\n",
    };
    const tasks: Record<string, string[]> = { "/proc/10/task": ["10", "11"], "/proc/20/task": ["20"] };
    expect(subtreeMemory(10, (file) => files[file], (dir) => tasks[dir], new Set())).toEqual({ resident: 1000 * 1024, own: 1000 * 1024 });
    expect(subtreeMemory(99, (file) => files[file], (dir) => tasks[dir], new Set())).toEqual({ resident: 0, own: 0 });
    expect(startTimeOf("7 (a (b) c) S 1 7 7 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 12345 100 5")).toBe("12345");
    expect(pollDelay(0)).toBe(500);
    expect(pollDelay(1000)).toBe(5000);
  });

  it("learns a task's own resident and swapped bytes from the same scan that measures its full resident tree", () => {
    const files: Record<string, string> = {
      "/proc/10/status": "PPid:\t1\nVmRSS:\t100 kB\nVmSwap:\t50 kB\n",
      "/proc/10/task/10/children": "20 50",
      "/proc/20/status": "PPid:\t10\nVmRSS:\t200 kB\nVmSwap:\t100 kB\n",
      "/proc/20/task/20/children": "30 40",
      "/proc/30/status": "PPid:\t20\nVmRSS:\t300 kB\n",
      "/proc/40/status": "PPid:\t20\nVmRSS:\t400 kB\n",
      "/proc/50/status": "PPid:\t10\nVmRSS:\t500 kB\n",
    };
    const tasks: Record<string, string[]> = { "/proc/10/task": ["10"], "/proc/20/task": ["20"] };
    const leased = new Set([10, 20, 30, 60]);
    const measure = (pid: number) => subtreeMemory(pid, (file) => files[file], (dir) => tasks[dir], leased);
    expect(measure(10)).toEqual({ resident: 1500 * 1024, own: 650 * 1024 });
    expect(measure(20)).toEqual({ resident: 900 * 1024, own: 700 * 1024 });
    files["/proc/30/status"] = "PPid:\t20\nVmRSS:\t3000 kB\n";
    expect(measure(10)).toEqual({ resident: 4200 * 1024, own: 650 * 1024 });
  });

  it("names a task by where it runs, and keeps a task's processes from loading the preload again", () => {
    expect(taskKey({ repo: "/w/workspace", within: "packages/a" }, ["node", "pnpm", "run", "test", "--", "-x"])).toBe("/w/workspace:packages/a#test");
    const files: Record<string, string> = {
      "/w/workspace/.git": "",
      "/w/workspace/.worktrees/x/.git": "gitdir: /w/workspace/.git/worktrees/x\n",
      "/w/workspace/.git/worktrees/x/commondir": "../..\n",
      "/b/workspace-copy/.worktrees/y/.git": "gitdir: /w/workspace/.git/worktrees/y\n",
      "/w/workspace/.git/worktrees/y/commondir": "../..\n",
      "/w/other/.git": "",
    };
    const place = (dir: string) => placeOf(dir, (file) => files[file] || undefined, (file) => file in files);
    expect([place("/w/workspace/packages/a"), place("/w/workspace/.worktrees/x/packages/a"), place("/b/workspace-copy/.worktrees/y/packages/a"), place("/w/other/packages/a"), place("/tmp/loose")])
      .toEqual([
        { repo: "/w/workspace", within: "packages/a" }, { repo: "/w/workspace", within: "packages/a" }, { repo: "/w/workspace", within: "packages/a" },
        { repo: "/w/other", within: "packages/a" }, { repo: "~", within: "." },
      ]);
    expect(taskKey({ repo: "~", within: "." }, ["node", "pnpm", "run", "console.log(\"x\")"])).toBe("~:.#");
    const url = "file:///opt/vs/memory-preload.ts?dir=%2Fdepot%2Fcache";
    expect(withoutPreload(`--max-old-space-size=8192 --import=${url}`, url)).toBe("--max-old-space-size=8192");
    expect(withoutPreload(`--import=${url}`, url)).toBeUndefined();
    expect(withoutPreload("--import=file:///other.ts", url)).toBe("--import=file:///other.ts");
  });

  it("keeps the task memory lease out of child Node options and preserves the child interpreter settings", () => {
    const preload = new URL("../../memory-preload.ts", import.meta.url).href;
    const childOptions = (options?: string) => execFileSync(process.execPath,
      ["-p", "JSON.stringify(process.env.NODE_OPTIONS ?? null)"], {
        env: withPreload({ ...process.env, NODE_OPTIONS: options, VIBESTACK_TASK: "1" }, preload), encoding: "utf8",
      }).trim();
    const configured = '--title="verify  fixture" --no-warnings';
    expect([childOptions(), childOptions(configured)]).toEqual(["null", JSON.stringify(configured)]);
  });

  it("writes files atomically via writeWhole with mode and recovers stale/corrupt locks", () => {
    withTempDir("vibestack-lock-", (dir) => {
      const target = path.join(dir, "nested", "data.json");
      writeWhole(target, "hello", { mode: 0o600 });
      expect(fs.readFileSync(target, "utf8")).toBe("hello");
      if (process.platform !== "win32") {
        expect(fs.statSync(target).mode & 0o777).toBe(0o600);
      }

      const lockFile = path.join(dir, "test.lock");
      fs.writeFileSync(lockFile, "not-a-pid\n");
      expect(typeof tryLock(lockFile)).toBe("number");
      const staleAt = new Date(Date.now() - 5_000);
      fs.utimesSync(lockFile, staleAt, staleAt);
      const held = tryLock(lockFile);
      expect(typeof held).toBe("function");
      expect(tryLock(lockFile)).toBe(process.pid);
      (held as () => void)();
      expect(fs.existsSync(lockFile)).toBe(false);
    });
  });
});

describe("command quoting and portability", () => {
  it("quotes cmd.exe arguments safely and rejects newlines or NUL bytes", () => {
    expect(quoteCmdArg("plain")).toBe("plain");
    expect(quoteCmdArg("a b")).toBe('"a b"');
    expect(quoteCmdArg("%PATH%")).toBe('""^%"PATH"^%""');
    expect(quoteCmdArg("c:\\dir\\")).toBe("c:\\dir\\");
    expect(quoteCmdArg("c:\\my dir\\")).toBe('"c:\\my dir\\\\"');
    expect(quoteCmdArg('say "hi"')).toBe('"say \\"hi\\""');
    expect(() => quoteCmdArg("bad\narg")).toThrow();
    expect(() => quoteCmdArg("bad\rarg")).toThrow();
    expect(() => quoteCmdArg("bad\0arg")).toThrow();
  });
});

describe("secrecy structural tainting", () => {
  it("rejects leaking a Secret via record equality into a public bool", () => {
    const secretType = { kind: "const", name: "SecretToken" };
    const recType = { kind: "const", name: "Session" };
    const typedefs = [
      { kind: "typedef", name: "SecretToken", type: { kind: "str" } },
      { kind: "typedef", name: "Session", type: { kind: "rec", fields: { kind: "row", fields: [{ fieldName: "tok", fieldType: secretType }], other: { kind: "empty" } } } },
    ];
    const ts = typeWalks(typedefs, "sec");
    const inferredMap = new Map<number, any>([
      [1, recType],
      [2, recType],
      [3, { kind: "bool" }],
      [4, recType],
      [5, recType],
    ]);
    const fun = {
      kind: "def",
      name: "leakEq",
      qualifier: "puredef",
      expr: {
        kind: "lambda",
        params: [
          { id: 1, name: "a" },
          { id: 2, name: "b" },
        ],
        expr: {
          id: 3,
          kind: "app",
          opcode: "eq",
          args: [
            { id: 4, kind: "name", name: "a" },
            { id: 5, kind: "name", name: "b" },
          ],
        },
      },
    };
    const roles = {
      stateType: undefined,
      transitions: [],
      always: [],
      sometimes: [],
      steps: [],
      leadsTo: [],
      laws: [],
      opaques: [],
      sender: undefined,
      output: undefined,
      refines: undefined,
      admits: undefined,
      subsets: [],
      checks: [],
    };
    expect(() => checkSecrets(
      {
        funs: [fun],
        vals: [],
        sig: () => ({ params: [{ name: "a", type: recType }, { name: "b", type: recType }], result: { kind: "bool" } }),
        inferred: (id) => inferredMap.get(id),
        where: (def) => `spec/sec.md:1 (${def})`,
        variants: new Set(),
      },
      roles,
      ts,
    )).toThrow(/secret/i);
  });
});

describe("codegen fixes (vibe, print, kinds)", () => {
  it("wraps single-variant Secret tagged union in Secret.schema", () => {
    const tsText = [
      'import type { Secret } from "vibestack/machine";',
      'export type SecretWrapped = Secret<"SecretWrapped", { tag: "Only"; value: string }>;',
      "",
    ].join("\n");
    const vibe = effectAdapter("tok", "spec/tok.md", tsText, "app");
    expect(vibe).toContain('tag: adapter_codec.Literal("Only")');
    expect(vibe).toContain("Codec<T.SecretWrapped>");
  });

  it("compiles chained .union() in linear size via interned helper", () => {
    const ts = typeWalks([], "u");
    let id = 1;
    const inferredMap = new Map<number, any>();
    const setInt = { kind: "set", elem: { kind: "int" } };
    const mkSet = (n: number) => {
      const nodeId = id++;
      inferredMap.set(nodeId, setInt);
      return { id: nodeId, kind: "app", opcode: "Set", args: [{ id: id++, kind: "int", value: n }] };
    };
    let expr: any = mkSet(0);
    for (let i = 1; i <= 14; i++) {
      const appId = id++;
      inferredMap.set(appId, setInt);
      expr = { id: appId, kind: "app", opcode: "union", args: [expr, mkSet(i)] };
    }
    const p = printer({
      types: ts,
      inferred: (nodeId) => inferredMap.get(nodeId),
      importedConstantType: () => undefined,
      ref: (n) => n,
      helper: (n) => `${n}_u`,
      bind: (n) => n,
      variants: new Set(),
      definitions: new Set(),
      simulatorOnly: new Set(),
      proof: false,
    });
    const rendered = p.ex(expr);
    expect(rendered).toContain("union0_u");
    expect(rendered.length).toBeLessThan(2000);
    expect(p.unions).toHaveLength(1);
  });

  it("sorts #set values with a reflexive comparator", () => {
    const decoded = plain({ "#set": [{ "#bigint": "3" }, { "#bigint": "1" }, { "#bigint": "2" }, { "#bigint": "1" }] }, () => false);
    expect(decoded).toEqual([1, 1, 2, 3]);
  });
});

describe("installed, toolchain, gen-fast, and cache fixes", () => {
  it("matches space-joined multi-file stamps on restored CI caches", () => {
    const prevCi = process.env.CI;
    process.env.CI = "true";
    try {
      const rec = "1:100:42:1700000000123456789:1700000000123456789:384 1:101:84:1700000001999999999:1700000001999999999:384";
      const cur = "2:200:42:1700000000000000000:1700000009000000000:384 2:201:84:1700000001000000000:1700000009000000000:384";
      const sameInodeMutated = "1:100:42:1700000000123456789:1700000009000000000:384 1:101:84:1700000001999999999:1700000009000000000:384";
      expect(stampsMatchRestored(rec, cur)).toBe(true);
      expect(stampsMatchRestored(rec, sameInodeMutated)).toBe(false);
    } finally {
      if (prevCi === undefined) delete process.env.CI;
      else process.env.CI = prevCi;
    }
  });

  it("handles malformed BigInt fields in parseStamps without throwing", () => {
    const parsed = parseStamps([["/tmp/x", "abc:1:2:3:4:384"]]);
    expect(parsed).toEqual([["/tmp/x", false, -1n, -1n, -1n, -1n, -1n, -1n]]);
  });

  it("preserves fresh transient .tmp/.seed files in collectGarbage and prunes stale ones", () => {
    withTempDir("vibestack-gc-", (root) => {
      const cacheDir = path.join(root, ".spec-cache");
      const sharedProofDir = path.join(root, "gen", "proof", ".shared");
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.mkdirSync(sharedProofDir, { recursive: true });

      const freshTmp = path.join(cacheDir, "prove-abc.json.zst.123.tmp");
      const freshSeed = path.join(cacheDir, "prove-abc.json.zst.123.seed");
      const staleTmp = path.join(cacheDir, "old.tmp");
      const stray = path.join(cacheDir, "stray.json");
      const staleDoo = path.join(sharedProofDir, "proof-lib-old.doo");
      const freshDoo = path.join(sharedProofDir, "proof-lib-new.doo");

      for (const f of [freshTmp, freshSeed, staleTmp, stray, staleDoo, freshDoo]) fs.writeFileSync(f, "x");
      const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
      const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      fs.utimesSync(staleTmp, fiveMinAgo, fiveMinAgo);
      fs.utimesSync(staleDoo, fortyDaysAgo, fortyDaysAgo);

      collectGarbage({ root, fresh: false, used: new Set() });

      expect(fs.existsSync(freshTmp)).toBe(true);
      expect(fs.existsSync(freshSeed)).toBe(true);
      expect(fs.existsSync(staleTmp)).toBe(false);
      expect(fs.existsSync(stray)).toBe(false);
      expect(fs.existsSync(staleDoo)).toBe(false);
      expect(fs.existsSync(freshDoo)).toBe(true);
    });
  });

  it("discovers versioned bundled Z3 in dafnyFastStamps", () => {
    withTempDir("vibestack-dafny-", (xdg) => {
      const dir = path.join(xdg, "vibestack", "dafny", "4.11");
      const dafnyExe = path.join(dir, process.platform === "win32" ? "dafny.exe" : "dafny");
      const z3Dir = path.join(dir, "z3", "bin");
      fs.mkdirSync(z3Dir, { recursive: true });
      fs.writeFileSync(dafnyExe, "#!/bin/sh\n");
      fs.chmodSync(dafnyExe, 0o755);
      const z3Ver = path.join(z3Dir, process.platform === "win32" ? "z3-4.12.1.exe" : "z3-4.12.1");
      fs.writeFileSync(z3Ver, "#!/bin/sh\n");
      fs.chmodSync(z3Ver, 0o755);

      const prevXdg = process.env.XDG_CACHE_HOME;
      process.env.XDG_CACHE_HOME = xdg;
      try {
        const stamps = dafnyFastStamps(dir);
        const z3Entry = stamps.find(([k]) => k === "dafny:z3");
        expect(z3Entry?.[1]).toContain(z3Ver);
      } finally {
        if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
        else process.env.XDG_CACHE_HOME = prevXdg;
      }
    });
  });
});

describe("parse, prove, review, and units fixes", () => {
  it("preserves /// doc comment immediately after block comment in codeOf", () => {
    expect(codeOf("/* a *//// doc\npure val x = 1")).toBe("/// doc pure val x = 1");
  });

  it("requires balanced parens in expandListHelpers lambdas", () => {
    expect(expandListHelpers("xs.every((x) => x > 0)")).toContain("foldl(true, (std_every_0, x) => std_every_0 and ( x > 0))");
    expect(expandListHelpers("xs.every(x => x > 0)")).toContain("foldl(true, (std_every_0, x) => std_every_0 and ( x > 0))");
    expect(expandListHelpers("xs.every(isOk)")).toContain("isOk(std_x_0)");
  });

  it("parses Windows CRLF Dafny verdicts and isolates prime/question-mark identifiers", () => {
    const dfy = [
      "lemma foo'()",
      "  ensures 1 == 2",
      "{",
      "}",
    ].join("\r\n");
    const region = { def: "foo'", generated: true };
    const regions = [region, region, region, region];
    const out = [
      "u.dfy(4,0): Error: a postcondition could not be proved on this return path",
      "u.dfy(2,10): Related location: this is the postcondition that could not be proved",
      "Dafny program verifier finished with 0 verified, 1 error",
    ].join("\r\n");
    const verdict = readVerdict(out, dfy, "u.dfy", regions);
    expect(verdict.errors.size).toBe(0);
    expect(verdict.unproved.size).toBe(1);

    const { copies, errors } = isolatedCopies(
      { dfy: dfy.replace(/\r\n/g, "\n"), regions },
      new Map([["foo'", (ensures) => ensures.map((line) => [line])]]),
      "iso",
    );
    expect(errors).toEqual([]);
    expect(copies).toHaveLength(1);
    expect(copies[0]!.lines[0]).toBe("lemma iso0_foo'()");
  });

  it("does not misclassify plain type aliases as sum variants in review.defines", () => {
    const aliasRule = {
      key: "r1",
      prose: "",
      code: "type OwnerId = UserId\ntype Status = Open | Closed\ntype Res = Ok(int)",
      defs: ["OwnerId", "Status", "Res"],
      line: 1,
    } as any;
    const defined = defines(aliasRule);
    expect(defined).toContain("OwnerId");
    expect(defined).not.toContain("UserId");
    expect(defined).toContain("Open");
    expect(defined).toContain("Closed");
    expect(defined).toContain("Ok");
  });

  it("allows import()/require() in comments and strings in checkVerifiedSource while rejecting calls", () => {
    expect(() => checkVerifiedSource("src/ok.ts", [
      "// import('foo') and require('bar')",
      'export const msg = "use import() or require()";',
      "export function add(a: number, b: number): number { return a + b; }",
    ].join("\n"))).not.toThrow();

    expect(() => checkVerifiedSource("src/bad1.ts", [
      'export function load() { return import("./x.ts"); }',
    ].join("\n"))).toThrow(/import\(\) or require\(\)/);

    expect(() => checkVerifiedSource("src/bad2.ts", [
      'export function load() { return require("fs"); }',
    ].join("\n"))).toThrow(/import\(\) or require\(\)/);
  });
});
