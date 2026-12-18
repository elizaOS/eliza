import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentFiles, isAgentFile } from "../agent.ts";

describe("box agent files", () => {
  it("ships no test file with the box agent", () => {
    expect(isAgentFile("box.ts")).toBe(true);
    expect(isAgentFile("bootstrap.sh")).toBe(true);
    expect(isAgentFile("box.test.ts")).toBe(false);
    expect(isAgentFile("box.spec.js")).toBe(false);
    expect(isAgentFile("box.d.ts")).toBe(false);
    expect(isAgentFile("shim.sh")).toBe(false);
    const names = agentFiles().map((file) => path.basename(file));
    expect(names).toContain("box.ts");
    expect(names).toContain("bootstrap.sh");
    expect(names.some((name) => /\.(?:test|spec)\.(?:ts|js)$/.test(name))).toBe(false);
  });
});
