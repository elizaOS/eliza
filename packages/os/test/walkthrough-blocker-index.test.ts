// spec/os/browser/pageCommands.md, "Story: Act on the page only as the task allows"
import { expect, it } from "vitest";
import { parsePlannerAction } from "../browser/src/walkthrough-engine.mjs";

it("a negative blocker index names no blocker and a listed index stands (spec/os/browser/pageCommands.md, 'Story: Act on the page only as the task allows')", () => {
  const held = parsePlannerAction({ kind: "dismiss_blocker", blockerIndex: -1 });
  expect(held.ok).toBe(false);
  const unlisted = parsePlannerAction({ kind: "dismiss_blocker" });
  expect(unlisted.ok && unlisted.action.blockerIndex).toBeUndefined();
  const listed = parsePlannerAction({ kind: "dismiss_blocker", blockerIndex: 0 });
  expect(listed.ok && listed.action.blockerIndex).toBe(0);
});
