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
  isPidAlive,
  limitedLevels,
  parseProcStatus,
  sumOwed,
  treeRss,
  tryLock,
  withPreload,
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
    expect(parseProcStatus(status)).toEqual({ ppid: 1000, rss: 65536 * 1024 });
    expect(parseProcStatus("Name:\tzombie\nPPid:\t1\n")).toEqual({ ppid: 1, rss: 0 });
    expect(parseProcStatus("Name:\tcorrupt\n")).toBeUndefined();
  });

  it("handles cyclic process parent graphs in treeRss without looping", () => {
    const table = new Map<number, { ppid: number; rss: number }>([
      [10, { ppid: 20, rss: 100 }],
      [20, { ppid: 10, rss: 200 }],
      [30, { ppid: 20, rss: 300 }],
    ]);
    expect(treeRss(10, table)).toBe(600);
    expect(treeRss(999, table)).toBe(0);
  });

  it("deduplicates nested ancestor/descendant leases in sumOwed", () => {
    const table = new Map<number, { ppid: number; rss: number }>([
      [100, { ppid: 1, rss: 50 }],
      [200, { ppid: 100, rss: 100 }],
      [300, { ppid: 200, rss: 150 }],
      [400, { ppid: 1, rss: 40 }],
    ]);
    const leases = [
      { pid: 100, estimate: 1000 },
      { pid: 200, estimate: 800 },
      { pid: 400, estimate: 500 },
    ];
    expect(sumOwed(leases, table)).toBe((1000 - 300) + (500 - 40));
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
      const rec = "1:100:42:1700000000123456789:1700000000123456789 1:101:84:1700000001999999999:1700000001999999999";
      const cur = "2:200:42:1700000000000000000:1700000009000000000 2:201:84:1700000001000000000:1700000009000000000";
      const sameInodeMutated = "1:100:42:1700000000123456789:1700000009000000000 1:101:84:1700000001999999999:1700000009000000000";
      expect(stampsMatchRestored(rec, cur)).toBe(true);
      expect(stampsMatchRestored(rec, sameInodeMutated)).toBe(false);
    } finally {
      if (prevCi === undefined) delete process.env.CI;
      else process.env.CI = prevCi;
    }
  });

  it("handles malformed BigInt fields in parseStamps without throwing", () => {
    const parsed = parseStamps([["/tmp/x", "abc:1:2:3:4"]]);
    expect(parsed).toEqual([["/tmp/x", false, -1n, -1n, -1n, -1n, -1n]]);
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
