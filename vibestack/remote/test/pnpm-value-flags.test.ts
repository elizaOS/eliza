import { describe, expect, it } from "vitest";
import { pnpmSubcommand } from "../project.ts";

describe("pnpmSubcommand", () => {
  it("skips the value of a global pnpm option that takes one", () => {
    expect(pnpmSubcommand(["--store-dir", "/tmp/store", "install"])).toEqual({ name: "install", index: 2 });
    expect(pnpmSubcommand(["--use-node-version", "22.1.0", "run", "build"])).toEqual({ name: "run", index: 2 });
    expect(pnpmSubcommand(["--cache-dir", "/tmp/cache", "config", "get", "registry"])).toEqual({ name: "config", index: 2 });
  });
});
