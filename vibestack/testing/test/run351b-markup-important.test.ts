import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readStoryMarkup } from "../../qa/markup.ts";

describe("story markup display", () => {
  it("hides markup styled display none important", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-markup-"));
    fs.mkdirSync(path.join(root, "src"));
    const read = (display: string) => {
      fs.writeFileSync(path.join(root, "src", "index.tsx"), `export const view = <div data-story="spec/index.md" style={{ display: "${display}" }}>hi</div>;`);
      return readStoryMarkup(root, ["src/"]);
    };
    const markup = read("none !important");
    expect(markup.bindings).toHaveLength(0);
    expect(markup.hiddenUi?.has("spec/index.md")).toBe(true);
    const spaced = read("none ! important");
    expect(spaced.bindings).toHaveLength(0);
    expect(spaced.hiddenUi?.has("spec/index.md")).toBe(true);
    const commented = read("none !/*c*/important");
    expect(commented.bindings).toHaveLength(0);
    expect(commented.hiddenUi?.has("spec/index.md")).toBe(true);
    const commentFirst = read("none /*c*/ !important");
    expect(commentFirst.bindings).toHaveLength(0);
    expect(commentFirst.hiddenUi?.has("spec/index.md")).toBe(true);
    const visible = read("block !important");
    expect(visible.bindings).toHaveLength(1);
    expect(visible.hiddenUi?.has("spec/index.md") ?? false).toBe(false);
  });
});
