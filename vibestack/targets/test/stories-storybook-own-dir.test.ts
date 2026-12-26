import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defineMain } from "../../stories/storybook.ts";

describe("storybook generated stories glob", () => {
  it("points at its own directory when the output is that directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-storybook-"));
    try {
      const dir = path.join(root, ".storybook");
      fs.mkdirSync(dir);
      expect(defineMain(dir, { out: ".storybook" }).stories[0]).toBe("./*.stories.tsx");
      expect(defineMain(dir, { out: "generated/stories" }).stories[0]).toBe("../generated/stories/*.stories.tsx");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
