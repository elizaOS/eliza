import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { appliedRecord, defaultProvision, deliverApplied, jobKey, Outage, refusesUpload, trimAppliedRecord, type Invocation } from "../client.ts";
import { boxHomeFiles, loadMachine, packRemote } from "../machine.ts";
import { boxRequirements, isOutput, parseRemoteProject, requirementsFor, returnsToLaptop, route, scriptOf, type Requirements } from "../project.ts";
import { writeFiles } from "./files.ts";

const GB = 1024 ** 3;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-client-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const project = (name: string, files: Record<string, string>): string => writeFiles(path.join(root, name), files);

describe("box sizing", () => {
  it("sizes the box for the largest remote command, ignoring local ones", () => {
    expect(boxRequirements([])).toEqual({ memoryBytes: 6 * GB, cpus: 4 });
    const layers = [{ memoryGb: 4 }, parseRemoteProject({ commands: { check: { memoryGb: 12, cpus: 8 }, deploy: { memoryGb: 64, local: true }, test: { cpus: 2 } } }, "x", "strict")];
    expect(boxRequirements(layers)).toEqual({ memoryBytes: 12 * GB, cpus: 8 });
    expect(boxRequirements([{ memoryGb: 2, commands: { "*": { memoryGb: 3 } } }])).toEqual({ memoryBytes: 3 * GB, cpus: 4 });
  });

  it("reserves a named limit in full and at most 2 GB of a default one", () => {
    const layers = [{ commands: { check: { memoryGb: 12 }, lint: { cpus: 2 } } }];
    expect(requirementsFor(layers, "check")).toMatchObject({ memoryBytes: 12 * GB, reserveBytes: 12 * GB });
    expect(requirementsFor(layers, "lint")).toMatchObject({ memoryBytes: 6 * GB, reserveBytes: 2 * GB });
    expect(requirementsFor([{ memoryGb: 1 }], null)).toMatchObject({ memoryBytes: GB, reserveBytes: GB });
    expect(requirementsFor([{ commands: { "*": { memoryGb: 5 } } }], "anything").reserveBytes).toBe(5 * GB);
  });
});

describe("outputs", () => {
  it("parses relative globs, defaults to gen/, and keeps them out of include", () => {
    expect(requirementsFor([], null).outputs).toEqual(["gen/**", "**/gen/**"]);
    expect(requirementsFor([], null).include).not.toContain("gen/**");
    expect(requirementsFor([parseRemoteProject({ outputs: ["dist/**"] }, "x", "strict")], null).outputs).toEqual(["dist/**"]);
    expect(() => parseRemoteProject({ outputs: ["../up"] }, "x", "strict")).toThrow(/outputs/);
    expect(() => parseRemoteProject({ outputs: "gen/**" }, "x", "strict")).toThrow(/outputs/);
  });

  it("leaves lazy outputs, by default the traces under any gen/, on the box and brings every other file back", () => {
    const needs = requirementsFor([], null);
    expect(needs.lazyOutputs).toEqual(["gen/traces/**", "**/gen/traces/**"]);
    const files = ["gen/model.ts", "gen/traces/checkout/1.itf.json", "apps/app/gen/traces/a.json", "apps/app/gen/machine.ts", "src/traces/kept.ts", "pnpm-lock.yaml", "gen/tracesx/a"];
    expect(files.map((file) => [isOutput(needs, file), returnsToLaptop(needs, file)])).toEqual([
      [true, true], [true, false], [true, false], [true, true], [false, true], [false, true], [true, true],
    ]);
    const own = requirementsFor([parseRemoteProject({ lazyOutputs: ["coverage/**"] }, "x", "strict")], null);
    expect(["gen/traces/a.json", "coverage/lcov.info"].map((file) => returnsToLaptop(own, file))).toEqual([true, false]);
    expect(returnsToLaptop(requirementsFor([{ lazyOutputs: [] }], null), "gen/traces/a.json")).toBe(true);
    expect(() => parseRemoteProject({ lazyOutputs: ["/abs/**"] }, "x", "strict")).toThrow(/lazyOutputs/);
  });
});

describe("env", () => {
  it("copies a named variable from the shell and sets NAME=value itself, whatever the value holds", () => {
    const project = parseRemoteProject({ env: ["CLOUDFLARE_API_TOKEN", "VITEST_MAX_WORKERS=2", "EMPTY=", "URL=https://x.test/?a=b c"] }, "x", "strict");
    expect(requirementsFor([project], null)).toMatchObject({
      envNames: ["CLOUDFLARE_API_TOKEN"], envValues: { VITEST_MAX_WORKERS: "2", EMPTY: "", URL: "https://x.test/?a=b c" },
    });
    expect(requirementsFor([], null)).toMatchObject({ envNames: [], envValues: {} });
    for (const bad of ["NOT VALID", "1ST=x", "=x", ""]) expect(() => parseRemoteProject({ env: [bad] }, "x", "strict")).toThrow(/env/);
  });
});

describe("history", () => {
  it("is never uploaded past 50 MB of what the box lacks, unless VSR_UPLOAD_HISTORY=1 asks", () => {
    const MB = 1024 ** 2;
    expect([
      refusesUpload(51 * MB, {}), refusesUpload(50 * MB, {}),
      refusesUpload(900 * MB, { VSR_UPLOAD_HISTORY: "1" }), refusesUpload(900 * MB, { VSR_UPLOAD_HISTORY: "0" }),
    ]).toEqual([true, false, false, true]);
  });
});

describe("outage", () => {
  it("gives up on a box after 30 minutes awake and six failed tries since this machine last woke, never counting a sleep", () => {
    let wall = 1_000_000_000, up = 5000;
    vi.spyOn(Date, "now").mockImplementation(() => wall);
    vi.spyOn(performance, "now").mockImplementation(() => up);
    try {
      const outage = new Outage();
      const fail = (wallMs: number, upMs: number) => { wall += wallMs; up += upMs; outage.failed(); return outage.hopeless(); };
      expect([fail(0, 0), fail(10 * 60_000, 10 * 60_000)]).toEqual([false, false]);
      expect(fail(60 * 60_000, 1000)).toBe(false);
      expect([fail(10 * 60_000, 10 * 60_000), fail(15 * 60_000, 15 * 60_000)]).toEqual([false, false]);
      expect([fail(10_000, 10_000), fail(10_000, 10_000), fail(10_000, 10_000)]).toEqual([false, false, true]);
      outage.over();
      expect(fail(31 * 60_000, 31 * 60_000)).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("command names", () => {
  it("looks overrides up by the tool pnpm exec, pnpm dlx and vsr run", () => {
    expect(scriptOf("pnpm", ["exec", "vitest", "run"])).toBe("vitest");
    expect(scriptOf("pnpm", ["--filter", "web", "exec", "tsc", "--noEmit"])).toBe("tsc");
    expect(scriptOf("pnpm", ["dlx", "cowsay", "hi"])).toBe("cowsay");
    expect(scriptOf("vsr", ["/usr/local/bin/dafny", "verify"])).toBe("dafny");
    expect(scriptOf("vsr", ["node", "vibestack/spec.ts", "check"])).toBe("node");
    expect([
      scriptOf("pnpm", ["exec", "env", "-u", "TURBO_CACHE_DIR", "pnpm", "verify"]),
      scriptOf("pnpm", ["exec", "env", "NODE_OPTIONS=--max-old-space-size=4608", "eslint", "."]),
      scriptOf("vsr", ["pnpm", "--filter", "web", "test"]),
      scriptOf("vsr", ["env", "-i", "CI=1", "/usr/bin/env", "VITEST_MAX_WORKERS=2", "pnpm", "run", "check"]),
      scriptOf("vsr", ["env", "CI=1"]),
      scriptOf("pnpm", ["exec", "env", "-S", "CI=1 pnpm --dir x verify"]),
      scriptOf("vsr", ["env", "-P", "/usr/local/bin", "-u", "X", "--", "pnpm", "lint"]),
      scriptOf("vsr", ["npm", "run", "verify:browser", "--", "--grep", "x"]),
      scriptOf("vsr", ["npm", "test"]),
    ]).toEqual(["verify", "eslint", "test", "check", null, "verify", "lint", "verify:browser", "test"]);
    const needs = (script: string | null): Requirements => requirementsFor([{ commands: { dafny: { memoryGb: 16 } } }], script);
    expect(needs(scriptOf("vsr", ["dafny", "verify"]))).toMatchObject({ memoryBytes: 16 * GB });
    expect(route("pnpm", ["exec", "vitest"], needs)).toEqual({ where: "remote", argv: ["pnpm", "exec", "vitest"], script: "vitest" });
  });

  it("treats a dev-server name in any colon segment as a watch run", () => {
    const watch = (script: string) => requirementsFor([], script).watch;
    expect(["dev", "dev:web", "web:dev", "test:watch", "app:storybook:serve"].map(watch)).toEqual([true, true, true, true, true]);
    expect(["devtools", "build", "test", "prestart", "watcher"].map(watch)).toEqual([false, false, false, false, false]);
  });
});

describe("job key", () => {
  it("is one job for the same worktree, directory, command, script, files and environment, and another when any of them differs", () => {
    const worktree = { path: "/w", gitDir: "/w/.git", commonDir: "/w/.git", repoKey: "r", key: "k", origin: null };
    const inv: Invocation = { argv: ["pnpm", "check"], script: "check", worktree, cwd: "/w/apps/web", env: {} };
    const snap = { tree: "a".repeat(40) };
    const key = jobKey(inv, snap, { CI: "1", TERM: "xterm" });
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(jobKey({ ...inv, env: { UNRELATED: "x" } }, { ...snap }, { TERM: "xterm", CI: "1" })).toBe(key);
    const others = [
      jobKey({ ...inv, worktree: { ...worktree, key: "other" } }, snap, { CI: "1", TERM: "xterm" }),
      jobKey({ ...inv, cwd: "/w" }, snap, { CI: "1", TERM: "xterm" }),
      jobKey({ ...inv, argv: ["pnpm", "check", "--fast"] }, snap, { CI: "1", TERM: "xterm" }),
      jobKey({ ...inv, script: null }, snap, { CI: "1", TERM: "xterm" }),
      jobKey(inv, { tree: "b".repeat(40) }, { CI: "1", TERM: "xterm" }),
      jobKey(inv, snap, { CI: "1", TERM: "dumb" }),
    ];
    expect(new Set([key, ...others]).size).toBe(7);
  });
});

describe("default provision", () => {
  it("runs doctor --install for vibestack and the projects on it, and otherwise Chromium where the root declares Playwright and Quint's evaluator where Quint is locked", () => {
    const tools = "  playwright:\n  '@informalsystems/quint':\n";
    expect(defaultProvision(project("plain", { "package.json": "{}" }))).toEqual([]);
    expect(defaultProvision(project("checkout", { "vibestack/spec.ts": "", "package.json": JSON.stringify({ devDependencies: { playwright: "1.65.0" } }), "pnpm-lock.yaml": tools })))
      .toEqual(["node vibestack/spec.ts doctor --install"]);
    expect(defaultProvision(project("template", { "package.json": JSON.stringify({ devDependencies: { vibestack: "^1.0.0", "@vitest/browser-playwright": "5.1.0" } }), "pnpm-lock.yaml": tools, "packages/ui/package.json": JSON.stringify({ devDependencies: { playwright: "1.65.0" } }) })))
      .toEqual(["pnpm exec vibestack doctor --install"]);
    expect(defaultProvision(project("nested", { "package.json": "{}", "pnpm-lock.yaml": tools })))
      .toEqual([expect.stringContaining("quint_evaluator-$(uname -m)-unknown-linux-gnu")]);
    expect(defaultProvision(project("browser", { "package.json": JSON.stringify({ devDependencies: { "@playwright/test": "1.65.0" } }), "pnpm-lock.yaml": "  '@playwright/test':\n" })))
      .toEqual(["pnpm exec playwright install --with-deps chromium"]);
  });
});

describe("shared spec results", () => {
  it("are granted to boxes only with a box token, as remote.json's sharedCache.spec allows, and a box with a box token never receives the write token", () => {
    const home = project("home", { ".npmrc": "registry=https://registry.example\n" });
    const cache = (value: unknown) => writeFiles(home, { ".config/vibestack/turbo-cache.json": JSON.stringify(value) });
    const apiUrl = "https://cache.example", writeToken = "w".repeat(64), boxToken = "b".repeat(64);
    const sent = () => Object.fromEntries(boxHomeFiles({ homeFiles: [".config/vibestack/turbo-cache.json", ".npmrc", ".absent"] }, home).map(([file, bytes]) => [file, bytes.toString()]));
    expect(packRemote({}, home)).toBeNull();
    expect(sent()).toEqual({ ".npmrc": "registry=https://registry.example\n" });
    cache({ apiUrl, writeToken });
    expect([{}, { sharedCache: { spec: "rw" as const } }].map((machine) => packRemote(machine, home))).toEqual([null, null]);
    expect(sent()).toEqual({ ".config/vibestack/turbo-cache.json": JSON.stringify({ apiUrl, writeToken }), ".npmrc": "registry=https://registry.example\n" });
    writeFiles(home, { ".config/vibestack/turbo-cache.json": `{"apiUrl":"${apiUrl}","writeToken":"${writeToken}","boxToken":` });
    expect(Object.keys(sent())).toEqual([".npmrc"]);
    cache({ apiUrl, writeToken, boxToken, note: "kept on this machine" });
    expect(JSON.parse(sent()[".config/vibestack/turbo-cache.json"]!)).toEqual({ apiUrl, boxToken });
    expect((["rw", "r", "off", undefined] as const).map((spec) => packRemote(spec ? { sharedCache: { spec } } : {}, home)))
      .toEqual([{ apiUrl, token: boxToken, mode: "rw" }, { apiUrl, token: boxToken, mode: "r" }, null, { apiUrl, token: boxToken, mode: "rw" }]);

    const config = project("config", {});
    const before = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = config;
    try {
      const machine = (body: unknown) => { writeFiles(config, { "vibestack/remote.json": JSON.stringify(body) }); return loadMachine().sharedCache; };
      expect([machine({ sharedCache: { spec: "r" } }), machine({ sharedCache: { spec: "off" } }), machine({ sharedCache: {} }), machine({})])
        .toEqual([{ spec: "r" }, { spec: "off" }, undefined, undefined]);
      const mistyped = [{ spec: "ro" }, { spec: "read" }, { spec: "OFF" }, { spec: false }, { spec: "everything" }, { Spec: "off" }, { spec: "off", specs: "off" }, "off", "rw", false, null, ["off"]];
      expect(mistyped.filter((sharedCache) => { try { machine({ sharedCache }); return true; } catch (error) { return !/remote\.json: sharedCache must be \{ "spec": "rw" \| "r" \| "off" \}/.test((error as Error).message); } })).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = before;
    }
  });
});

describe("applied record recency", () => {
  it("ages a re-delivered numeric path from its last delivery, so the trim keeps it", () => {
    const record = appliedRecord([["42", "a"], ["old.txt", "b"], ["100", "c"]]);
    deliverApplied(record, "42", "a2");
    trimAppliedRecord(record, 2);
    expect([...record]).toEqual([["100", "c"], ["42", "a2"]]);
  });

  it("loads a legacy object record in its stored order", () => {
    expect([...appliedRecord({ "a.txt": "a", "b.txt": "b" })]).toEqual([["a.txt", "a"], ["b.txt", "b"]]);
    expect([...appliedRecord(undefined)]).toEqual([]);
  });
});
