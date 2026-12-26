import { expect, test } from "vitest";
import { toAgent } from "../src/dev/launch.vibe";

test("a launch naming one plugin id twice is refused", () => {
  const plugins = [{ name: "a", id: "a" }, { name: "a2", id: "a" }];
  expect(toAgent({ kind: "start", plugins })).toBeUndefined();
  expect(toAgent({ kind: "start", plugins: [{ name: "a", id: "a" }] })).toBeDefined();
});
