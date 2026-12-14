import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { writeEvidenceBundle, type QaEvidenceBundle } from "../evidence.ts";

const bundle = (storyId: string): QaEvidenceBundle => ({
  storyId, status: "pass", timestamp: "2026-01-01T00:00:00.000Z",
  consoleErrors: [], pageErrors: [], failedRequests: [], overflowFindings: [],
});

describe("writeEvidenceBundle", () => {
  it("keeps two slugs that sanitize alike in two directories", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "qa-evidence-slug-"));
    const first = writeEvidenceBundle(root, "a/b", bundle("first"));
    const second = writeEvidenceBundle(root, "a-b", bundle("second"));
    expect(first.evidenceDir).not.toBe(second.evidenceDir);
    expect(JSON.parse(fs.readFileSync(first.summaryPath, "utf8")).storyId).toBe("first");
    expect(JSON.parse(fs.readFileSync(second.summaryPath, "utf8")).storyId).toBe("second");
  });
});
