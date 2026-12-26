import { expect, test } from "vitest";
import { extractShape } from "../verify.ts";

test("a self-referencing value shapes its cycle as unknown instead of overflowing", () => {
  const value: Record<string, unknown> = { name: "ada" };
  value.self = value;
  expect(extractShape(value)).toEqual({
    kind: "object",
    fields: {
      name: { kind: "string" },
      self: { kind: "unknown" },
    },
  });
});

test("a shared acyclic sub-value still expands at every use", () => {
  const shared = { count: 1 };
  expect(extractShape({ left: shared, right: shared })).toEqual({
    kind: "object",
    fields: {
      left: { kind: "object", fields: { count: { kind: "number" } } },
      right: { kind: "object", fields: { count: { kind: "number" } } },
    },
  });
});
