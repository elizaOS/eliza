import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openJournal } from "../../remote/job.ts";

const out = (text: string) => ({ t: "out" as const, data: Buffer.from(text).toString("base64") });
const texts = (journal: ReturnType<typeof openJournal>, tail: number) =>
  [...journal.read(0, tail)].map(({ line }) => Buffer.from((JSON.parse(line) as { data: string }).data, "base64").toString());

describe("journal tail partial line", () => {
  it("counts the last line still being written as a line", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-journal-"));
    const journal = openJournal(dir);
    try {
      journal.append(out("first\n"));
      journal.append(out("second\n"));
      journal.append(out("partial"));
      expect(texts(journal, 1)).toEqual(["partial"]);
      expect(texts(journal, 2)).toEqual(["second\n", "partial"]);
      expect(texts(journal, 3)).toEqual(["first\n", "second\n", "partial"]);
      expect(journal.trims(0, 1)).toBe(true);
    } finally {
      journal.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
