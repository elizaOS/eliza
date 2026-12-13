// spec/os/browser/pageCommands.md, "Story: Act on the page only as the task allows"
import { expect, it } from "vitest";
import { parsePlannerAction } from "../browser/src/walkthrough-engine.mjs";

it("a batch naming one field twice is refused and distinct fields stand (spec/os/browser/pageCommands.md, 'Story: Act on the page only as the task allows')", () => {
  expect(parsePlannerAction({ kind: "fill_fields", fields: [{ ref: "e1", value: "a" }, { ref: "e1", value: "b" }] }).ok).toBe(false);
  expect(parsePlannerAction({ kind: "fill_fields", fields: [{ ref: "e1", value: "a" }, { ref: "e2", value: "b" }] }).ok).toBe(true);
});
