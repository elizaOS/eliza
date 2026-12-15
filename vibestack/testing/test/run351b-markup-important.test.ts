import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readStoryMarkup } from "../../qa/markup.ts";

describe("story markup display", () => {
  it("hides markup styled display none important", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-markup-"));
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "index.tsx"), "export const view = <div data-story=\"spec/index.md\" style={{ display: \"none !important\" }}>hi</div>;");
    const markup = readStoryMarkup(root, ["src/"]);
    expect(markup.bindings).toHaveLength(0);
    expect(markup.hiddenUi?.has("spec/index.md")).toBe(true);
  });
});
