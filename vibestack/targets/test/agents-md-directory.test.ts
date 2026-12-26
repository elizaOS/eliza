import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkProjectAgents } from "../../skill-links.ts";

describe("linkProjectAgents AGENTS.md directory", () => {
  it("does not link CLAUDE.md to an AGENTS.md that is a directory", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-agents-dir-"));
    fs.mkdirSync(path.join(project, "AGENTS.md"), { recursive: true });
    const linked = linkProjectAgents(project, () => {});
    expect(fs.lstatSync(path.join(project, "CLAUDE.md"), { throwIfNoEntry: false })).toBeUndefined();
    expect(linked).not.toContain("CLAUDE.md");
  });
});
