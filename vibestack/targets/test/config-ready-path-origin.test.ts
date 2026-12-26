import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../config.ts";

const rootWith = (readyPath: string) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-ready-"));
  fs.writeFileSync(path.join(root, "vibestack.json"), JSON.stringify({ explore: { readyPath } }));
  return root;
};

describe("explore.readyPath", () => {
  it("refuses a ready path that leaves the served origin", () => {
    expect(() => loadConfig(rootWith("//evil.example/health"))).toThrow(/readyPath/);
    expect(() => loadConfig(rootWith("/\\evil.example/health"))).toThrow(/readyPath/);
  });
  it("keeps a path on the served origin", () => {
    expect(loadConfig(rootWith("/health?ready=1")).explore?.readyPath).toBe("/health?ready=1");
  });
});
