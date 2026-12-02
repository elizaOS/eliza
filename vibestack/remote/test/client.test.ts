import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defaultProvision } from "../client.ts";
import { boxRequirements, parseRemoteProject, requirementsFor, route, scriptOf, type Requirements } from "../project.ts";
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
});

describe("command names", () => {
  it("looks overrides up by the tool pnpm exec, pnpm dlx and vsr run", () => {
    expect(scriptOf("pnpm", ["exec", "vitest", "run"])).toBe("vitest");
    expect(scriptOf("pnpm", ["--filter", "web", "exec", "tsc", "--noEmit"])).toBe("tsc");
    expect(scriptOf("pnpm", ["dlx", "cowsay", "hi"])).toBe("cowsay");
    expect(scriptOf("vsr", ["/usr/local/bin/dafny", "verify"])).toBe("dafny");
    expect(scriptOf("vsr", ["node", "vibestack/spec.ts", "check"])).toBe("node");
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

describe("default provision", () => {
  it("installs Dafny for vibestack projects, Chromium where Playwright is locked and Quint's evaluator where Quint is", () => {
    expect(defaultProvision(project("plain", { "package.json": "{}" }))).toEqual([]);
    expect(defaultProvision(project("tools", { "vibestack/spec.ts": "", "pnpm-lock.yaml": "  '@playwright/test':\n  '@informalsystems/quint':\n" })))
      .toEqual(["node vibestack/spec.ts doctor --install-dafny", "pnpm exec playwright install --with-deps chromium", expect.stringContaining("quint_evaluator-$(uname -m)-unknown-linux-gnu")]);
    expect(defaultProvision(project("app", { "package.json": JSON.stringify({ devDependencies: { vibestack: "^1.0.0" } }) })))
      .toEqual(["pnpm exec vibestack doctor --install-dafny"]);
  });
});
