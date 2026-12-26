import { describe, expect, it } from "vitest";
import { UnmatchedCannedRequestError } from "../fixtures.ts";

describe("UnmatchedCannedRequestError availableRules", () => {
  it("copies the rule list, so later mutation cannot rewrite the error", () => {
    const rules = ["rule-a"];
    const err = new UnmatchedCannedRequestError("canned", "turn=1", rules);
    rules.push("rule-b");
    (err.availableRules as string[]).length = 0;
    expect(err.message).toContain("Available rules (1): rule-a");
    expect(rules).toEqual(["rule-a", "rule-b"]);
  });
});
