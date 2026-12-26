import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { pendingNotes } from "../../prototype-notes.ts";

it("reads prototype notes saved with a byte order mark", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-prototype-notes-"));
  try {
    fs.mkdirSync(path.join(root, "prototype"));
    const file = path.join(root, "prototype", ".notes.json");
    fs.writeFileSync(file, "\uFEFF" + JSON.stringify({
      v: 1,
      notes: [{ file: "prototype/index.html", note: "Move  the button" }],
    }));
    expect(pendingNotes(root)).toEqual({
      notes: ["prototype/index.html: Move the button"],
    });

    fs.writeFileSync(file, "\uFEFF{not json");
    expect(pendingNotes(root)).toEqual({ unreadable: "it is not valid JSON" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
