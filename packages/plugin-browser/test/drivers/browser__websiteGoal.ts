// spec/browser/websiteGoal.md, "Story: Preserve a checked answer while honoring the task's completion and ownership fences"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/browser__websiteGoal.conformance.ts";
import type { WebsiteResult } from "../../gen/browser__websiteGoal.ts";
import { makeWebsiteGoalCoordinator, type WebsiteGoalCoordinator } from "../../src/website-goal.vibe";

const coordinators = new Map<string, WebsiteGoalCoordinator>();

const coordinatorFor = (key: string): WebsiteGoalCoordinator => {
  const existing = coordinators.get(key);
  if (existing !== undefined) return existing;
  const created = Effect.runSync(makeWebsiteGoalCoordinator());
  coordinators.set(key, created);
  return created;
};

export const driver: Driver<WebsiteResult> = {
  reset: () => {
    coordinators.clear();
  },
  dispatch: (key, event) =>
    Effect.runSync(coordinatorFor(key).step(event)) === undefined ? "refused" : "accepted",
  receive: (key, raw) =>
    Effect.runSync(coordinatorFor(key).receive(raw)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(coordinatorFor(key).state()),
};

export const options: Options<WebsiteResult> = { keys: ["goal-a", "goal-b"] };
