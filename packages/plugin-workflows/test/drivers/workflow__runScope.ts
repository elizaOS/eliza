// spec/workflow/runScope.md, "Story: A reviewed calendar read stays inside its run's scope"
import type { Driver } from "../../gen/workflow__runScope.conformance.ts";
import type { Event } from "../../gen/workflow__runScope.ts";
import { workflowDriver } from "../support/service.ts";

export const driver = workflowDriver("runScope", {
  step: (service, id, event: Event) => service.runScopeStep(id, event),
  observe: (service, id) => service.runScopeState(id),
}) satisfies Driver & AsyncDisposable;

export const options = { keys: ["a", "b"] };
