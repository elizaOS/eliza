import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pendingNotes } from "../../prototype-notes.ts";

describe("pendingNotes truncation", () => {
  it("truncates a long note without splitting a character", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "notes-"));
    try {
      fs.mkdirSync(path.join(root, "prototype"));
      const note = `${"a".repeat(78)}\u{1F600}${"b".repeat(10)}`;
      fs.writeFileSync(path.join(root, "prototype/.notes.json"), JSON.stringify({ v: 1, notes: [{ file: "src/a.ts", note }] }));
      expect(pendingNotes(root)).toEqual({ notes: [`src/a.ts: ${"a".repeat(78)}…`] });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
