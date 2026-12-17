import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openJournal } from "../../remote/job.ts";

describe("openJournal", () => {
  it("drops no journal output for a limit that is not positive", () => {
    for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-limit-"));
      const journal = openJournal(dir, limit);
      journal.append({ t: "out", data: Buffer.from("hello\n").toString("base64") });
      expect([...journal.read(0)]).toHaveLength(1);
      journal.close();
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-limit-"));
    const journal = openJournal(dir, 10);
    journal.append({ t: "out", data: Buffer.from("x".repeat(100)).toString("base64") });
    expect([...journal.read(0)]).toHaveLength(0);
    journal.close();
  });
});
