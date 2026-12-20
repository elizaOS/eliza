import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readStoryMarkup } from "../../qa/markup.ts";

describe("readStoryMarkup directory spelling", () => {
  it("finds bindings under a directory named without a trailing slash", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-markup-"));
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "index.html"), "<main data-story=\"spec/index.md\">hi</main>");
    const markup = readStoryMarkup(root, ["src"]);
    expect(markup.bindings.map((binding) => binding.file)).toEqual(["src/index.html"]);
    expect(readStoryMarkup(root, ["src", "src/"]).bindings).toHaveLength(1);
    expect(readStoryMarkup(root, ["src/", "src//"]).bindings).toHaveLength(1);
    expect(readStoryMarkup(root, ["src//"]).bindings.map((binding) => binding.file)).toEqual(["src/index.html"]);
    expect(readStoryMarkup(root, ["src\\"]).bindings.map((binding) => binding.file)).toEqual(["src/index.html"]);
  });
});
