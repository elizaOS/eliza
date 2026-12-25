import { expect, test } from "vitest";
import { fromAgent } from "../src/dev/launch.vibe";

test("no launch invocation answers that names nothing", () => {
  expect(fromAgent({ kind: "invoke", id: "   ", payload: {} })).toBeUndefined();
  expect(fromAgent({ kind: "invoke", id: "req-1", payload: {} })?.kind).toBe("invoke");
});
