import { expect, test } from "vitest";
import { ruleKey } from "../src/markdown.ts";

test("two rules stay apart however their titles are slashed", () => {
  expect(ruleKey("a / b", "c")).not.toBe(ruleKey("a", "b / c"));
  expect(ruleKey("Story", "Rule")).toBe("Story / Rule");
});
