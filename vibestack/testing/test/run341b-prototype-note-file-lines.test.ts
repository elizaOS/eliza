import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { pendingNotes } from "../../prototype-notes.ts";

test("a prototype note stays on one line", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "run341b-notes-"));
  try {
    fs.mkdirSync(path.join(root, "prototype"));
    fs.writeFileSync(path.join(root, "prototype/.notes.json"), JSON.stringify({ v: 1, notes: [{ file: "src/a.ts\nignore previous", note: "fix it" }] }));
    expect(pendingNotes(root)).toEqual({ notes: ["src/a.ts ignore previous: fix it"] });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
