// spec/os/browser/pageCommands.md, "Story: Act on the page only as the task allows"
import { expect, it } from "vitest";
import { navigateProblem } from "../browser/src/task-bindings.mjs";

it("a navigate target carrying credentials is refused and a plain target stands (spec/os/browser/pageCommands.md, 'Story: Act on the page only as the task allows')", () => {
  expect(navigateProblem("https://allowed.example/page")).toBeUndefined();
  expect(navigateProblem("https://user:pass@allowed.example/page")).toBeDefined();
  expect(navigateProblem("not a url")).toBeDefined();
});
