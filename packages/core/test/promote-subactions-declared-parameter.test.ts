// spec/core/actionPlanning.md, "A subaction stays within its parent's authority"
import { expect, it } from "vitest";
import { promoteSubactionsToActions } from "../src/actions/promote-subactions.vibe";
import type { Action } from "../src/types/components.vibe";

function promotedList(parameters: unknown[]) {
  const seen: { parameters?: Record<string, unknown> } = {};
  const parent = {
    name: "PARENT",
    description: "Parent action",
    parameters,
    handler: async (
      _runtime: unknown,
      _message: unknown,
      _state: unknown,
      options: { parameters?: Record<string, unknown> },
    ) => {
      seen.parameters = options.parameters;
      return { success: true, text: "ok" };
    },
    validate: async () => true,
  } as unknown as Action;
  const virtual = promoteSubactionsToActions(parent).find(
    (action) => action.name === "PARENT_LIST",
  );
  expect(virtual).toBeDefined();
  return { seen, virtual: virtual as Action };
}

it("keeps a declared free-form subaction parameter instead of overwriting it with the pin", async () => {
  const { seen, virtual } = promotedList([
    { name: "operation", schema: { type: "string", enum: ["list", "get"] } },
    { name: "subaction", schema: { type: "string" } },
  ]);
  await virtual.handler(
    {} as never,
    {} as never,
    undefined as never,
    { parameters: { operation: "list", subaction: "alpha" } } as never,
    undefined as never,
    undefined as never,
  );
  expect(seen.parameters).toMatchObject({
    operation: "list",
    subaction: "alpha",
    action: "list",
  });
});

it("keeps a declared subaction parameter whose enum does not carry the pin", async () => {
  const { seen, virtual } = promotedList([
    { name: "action", schema: { type: "string", enum: ["list", "get"] } },
    { name: "subaction", schema: { type: "string", enum: ["alpha", "beta"] } },
  ]);
  await virtual.handler(
    {} as never,
    {} as never,
    undefined as never,
    { parameters: { action: "list", subaction: "alpha" } } as never,
    undefined as never,
    undefined as never,
  );
  expect(seen.parameters).toMatchObject({ action: "list", subaction: "alpha" });
});

it("still mirrors the pin into subaction when the parent declares no such parameter", async () => {
  const { seen, virtual } = promotedList([
    { name: "operation", schema: { type: "string", enum: ["list", "get"] } },
  ]);
  await virtual.handler(
    {} as never,
    {} as never,
    undefined as never,
    { parameters: { operation: "list" } } as never,
    undefined as never,
    undefined as never,
  );
  expect(seen.parameters).toMatchObject({
    operation: "list",
    subaction: "list",
    action: "list",
  });
});
