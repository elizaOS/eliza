// spec/os/browser/pageCommands.md, "Story: Act on the page only as the task allows"
import { expect, it } from "vitest";
import { parsePlannerAction } from "../browser/src/walkthrough-engine.mjs";

it("a repeated option or quote is offered once and distinct choices stand (spec/os/browser/pageCommands.md, 'Story: Act on the page only as the task allows')", () => {
  const asked = parsePlannerAction({ kind: "ask_user", question: "Which?", options: ["Yes", "Yes", "No"] });
  expect(asked.ok && asked.action.options).toEqual(["Yes", "No"]);
  const done = parsePlannerAction({ kind: "complete", summary: "Done", quotes: ["x", "x", "y"] });
  expect(done.ok && done.action.quotes).toEqual(["x", "y"]);
});
