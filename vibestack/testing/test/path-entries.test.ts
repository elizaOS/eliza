import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { absoluteEntries } from "../../path-entries.ts";
import { testInputs } from "../../util.ts";

describe("the PATH a check runs on", () => {
  it("drops the relative entries pnpm exec and an empty entry put on PATH, and keeps the rest in order", () => {
    expect(absoluteEntries("./node_modules/.bin:/repo/node_modules/.bin:/usr/bin", ":", path.posix.isAbsolute)).toBe("/repo/node_modules/.bin:/usr/bin");
    expect(absoluteEntries("/a::/b:bin:.", ":", path.posix.isAbsolute)).toBe("/a:/b");
    expect(absoluteEntries(".\\node_modules\\.bin;C:\\repo\\node_modules\\.bin;C:\\Windows", ";", path.win32.isAbsolute)).toBe("C:\\repo\\node_modules\\.bin;C:\\Windows");
  });

  it("leaves a PATH as it is where it has no relative entry, or no absolute one to keep", () => {
    expect(absoluteEntries("/usr/local/bin:/usr/bin", ":", path.posix.isAbsolute)).toBe("/usr/local/bin:/usr/bin");
    expect(absoluteEntries("./node_modules/.bin", ":", path.posix.isAbsolute)).toBe("./node_modules/.bin");
    expect(absoluteEntries(undefined)).toBeUndefined();
  });

  it("matches pnpm's Vitest receipt across launches while preserving user search order and CI mode", () => {
    const store = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "vitest-path-"));
    const saved = { NODE_PATH: process.env.NODE_PATH, CI: process.env.CI };
    try {
      const root = path.join(store, "vitest@5");
      const modules = path.join(root, "node_modules");
      const vitest = path.join(modules, "vitest");
      const win = process.platform === "win32";
      const shim = path.join(modules, ".bin", win ? "vitest.cmd" : "vitest");
      const prefix = [path.join(vitest, "node_modules"), modules, path.join(store, "node_modules")].join(path.delimiter);
      fs.mkdirSync(path.dirname(shim), { recursive: true });
      fs.mkdirSync(vitest);
      fs.writeFileSync(path.join(vitest, "package.json"), JSON.stringify({ name: "vitest" }));
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
      fs.writeFileSync(shim, win ? `@SET "NODE_PATH=${prefix};%NODE_PATH%"` : `export NODE_PATH="${prefix}:$NODE_PATH"`);
      delete process.env.CI;
      const key = (...entries: string[]) => {
        process.env.NODE_PATH = entries.join(path.delimiter);
        return testInputs(root);
      };
      const plain = key();
      expect(plain).toBeDefined();
      expect(key(prefix)).toBe(plain);
      const custom = key("first", "second");
      expect(custom).not.toBe(plain);
      expect(key(prefix, prefix, "first", "second")).toBe(custom);
      expect(key(prefix, "second", "first")).not.toBe(custom);
      expect(key("first", prefix, "second")).not.toBe(custom);
      expect(key(prefix + "-other")).not.toBe(plain);
      process.env.CI = "true";
      expect(key(prefix)).not.toBe(plain);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      fs.rmSync(store, { recursive: true, force: true });
    }
  });
});
