import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { readStoryMarkup } from "../../qa/markup.ts";

test("a story mark spread onto an element is read like a written one", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-markup-"));
  try {
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "App.tsx"), [
      'export const App = () => <main {...{ "data-story": "spec/index.md, \\"Story: Check out\\"", "data-quint": "checkout" }} />;',
      'export const Later = () => <section {...{ "data-story": "stale" }} data-story="spec/index.md, \\"Story: Pay\\"" />;',
    ].join("\n"));
    const markup = readStoryMarkup(root, ["src"]);
    expect(markup.errors).toEqual([]);
    expect(markup.bindings.map(({ id, quint }) => [id, quint])).toEqual([
      ['spec/index.md, "Story: Check out"', "checkout"],
      ['spec/index.md, "Story: Pay"', undefined],
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
