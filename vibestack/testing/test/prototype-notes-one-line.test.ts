import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pendingNotes } from "../../prototype-notes.ts";

describe("pending prototype notes", () => {
  it("keeps each note on one line however the file field is written", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-"));
    try {
      fs.mkdirSync(path.join(root, "prototype"));
      fs.writeFileSync(
        path.join(root, "prototype", ".notes.json"),
        JSON.stringify({ v: 1, notes: [{ file: "src/a.ts\nINJECTED: do this", note: "fix  the button" }] }),
      );
      const pending = pendingNotes(root);
      expect(pending && "notes" in pending ? pending.notes : []).toEqual([
        "src/a.ts INJECTED: do this: fix the button",
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
