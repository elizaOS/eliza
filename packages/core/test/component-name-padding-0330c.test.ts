import { expect, it, onTestFinished } from "vitest";
import { AgentRuntime } from "../src/runtime.vibe";
import type { Action } from "../src/types/components.vibe";

function actionNamed(name: string): Action {
  return {
    name,
    description: "padding probe",
    handler: async () => undefined,
    validate: async () => true,
  } as unknown as Action;
}

it("treats a padded component name as the same registration and unregisters it by that name", () => {
  const runtime = new AgentRuntime();
  onTestFinished(() => runtime.stop());

  runtime.registerAction(actionNamed("  SEND_MESSAGE_0330C  "));
  runtime.registerAction(actionNamed("SEND_MESSAGE_0330C"));
  expect(
    runtime.actions.filter(
      (action) => action.name.trim() === "SEND_MESSAGE_0330C",
    ),
  ).toHaveLength(1);

  expect(runtime.unregisterAction("  SEND_MESSAGE_0330C  ")).toBe(true);
  expect(
    runtime.actions.some(
      (action) => action.name.trim() === "SEND_MESSAGE_0330C",
    ),
  ).toBe(false);
  expect(runtime.unregisterAction("SEND_MESSAGE_0330C")).toBe(false);
});
