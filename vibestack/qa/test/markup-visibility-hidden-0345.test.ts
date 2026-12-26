import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { readStoryMarkup } from "../markup.ts";

it("hides story markup under visibility hidden while a visible child still counts", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-markup-visibility-"));
  try {
    fs.writeFileSync(path.join(root, "index.html"), [
      `<div style="visibility: hidden" data-story='spec/index.md, "Story: Html hidden"'>`,
      `  <span style="visibility: visible" data-story='spec/index.md, "Story: Html visible"'>Shown</span>`,
      `</div>`,
      `<div style="visibility: collapse !important; visibility: visible" data-story='spec/index.md, "Story: Html important"'>Hidden</div>`,
    ].join("\n"));
    fs.writeFileSync(path.join(root, "App.tsx"), [
      `export const App = () => (<>`,
      `  <section style={{ visibility: "hidden" }} data-story={'spec/index.md, "Story: Jsx hidden"'}>`,
      `    <span style={{ visibility: "visible" }} data-story={'spec/index.md, "Story: Jsx visible"'}>Shown</span>`,
      `  </section>`,
      `  <aside style={{ visibility: "collapse" }} data-story={'spec/index.md, "Story: Jsx collapse"'}>Hidden</aside>`,
      `</>);`,
    ].join("\n"));

    const result = readStoryMarkup(root, []);
    expect(result.errors).toEqual([]);
    expect(result.bindings.map((binding) => binding.id).sort()).toEqual([
      'spec/index.md, "Story: Html visible"',
      'spec/index.md, "Story: Jsx visible"',
    ]);
    expect([...(result.hiddenUi ?? [])].sort()).toEqual([
      'spec/index.md, "Story: Html hidden"',
      'spec/index.md, "Story: Html important"',
      'spec/index.md, "Story: Jsx collapse"',
      'spec/index.md, "Story: Jsx hidden"',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
