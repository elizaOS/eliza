import { describe, expect, it } from "vitest";
import { pendingKey } from "../../review.ts";

describe("pendingKey", () => {
  it("reads a removed rule's key after the last double space", () => {
    expect(pendingKey({ where: "specs/a.md  rule-key", status: "removed or renamed" })).toBe("rule-key");
    expect(pendingKey({ where: "specs/my  spec.md  rule-key", status: "removed or renamed" })).toBe("rule-key");
  });
  it("falls back to the document key when there is no key after the separator", () => {
    expect(pendingKey({ where: "specs/a.md  ", status: "removed or renamed" })).toBe("@document");
    expect(pendingKey({ where: "specs/a.md", status: "document changed" })).toBe("@document");
  });
});
