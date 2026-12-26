import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeEvidenceBundle } from "../../qa/evidence.ts";

const bundle = { storyId: "s", status: "pass" as const, timestamp: "2026-01-01T00:00:00Z", consoleErrors: [], pageErrors: [], failedRequests: [], overflowFindings: [] };

describe("evidence bundle folders", () => {
  it("keeps slugs that sanitize alike in distinct folders", () => {
    const root = mkdtempSync(join(tmpdir(), "evidence-"));
    const a = writeEvidenceBundle(root, "a/b", bundle);
    const b = writeEvidenceBundle(root, "a-b", bundle);
    expect(a.evidenceDir).not.toBe(b.evidenceDir);
    expect(b.evidenceDir.endsWith(join("evidence", "a-b"))).toBe(true);
  });
});
