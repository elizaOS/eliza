import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { appendJsonlRotated } from "../../remote/lock.ts";

describe("appendJsonlRotated keepLines", () => {
  it("keeps no journal lines when rotation is told to keep none", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jsonl-keep-"));
    const file = path.join(dir, "log.jsonl");
    fs.writeFileSync(file, "{\"n\":1}\n{\"n\":2}\n{\"n\":3}\n");
    await appendJsonlRotated(file, { n: 4 }, path.join(dir, "lock"), 1, 0);
    expect(fs.readFileSync(file, "utf8")).toBe("");
    fs.writeFileSync(file, "{\"n\":1}\n{\"n\":2}\n{\"n\":3}\n");
    await appendJsonlRotated(file, { n: 4 }, path.join(dir, "lock"), 1, 2);
    expect(fs.readFileSync(file, "utf8")).toBe("{\"n\":3}\n{\"n\":4}\n");
  });
});
