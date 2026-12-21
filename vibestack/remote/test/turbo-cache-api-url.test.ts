import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { turboCache } from "../depot.ts";

describe("turbo cache api url", () => {
  it("names the machine cache however its trailing slashes are spelled", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vs-turbo-cache-"));
    const home = path.join(root, "home");
    const worktree = path.join(root, "worktree");
    fs.mkdirSync(path.join(home, ".config", "vibestack"), { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(home, ".config", "vibestack", "turbo-cache.json"),
      JSON.stringify({ apiUrl: "https://cache.example", boxToken: "box-token" }));
    fs.writeFileSync(path.join(worktree, "turbo.json"),
      JSON.stringify({ remoteCache: { apiUrl: "https://cache.example/" } }));
    expect(turboCache(worktree, home)?.apiUrl).toBe("https://cache.example");
    fs.writeFileSync(path.join(worktree, "turbo.json"),
      JSON.stringify({ remoteCache: { apiUrl: "https://other.example/" } }));
    expect(turboCache(worktree, home)).toBeNull();
  });
});
