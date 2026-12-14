// spec/console/index.md, "Story: Reach my running agent only from my own console"
import { expect, it } from "vitest";
import { hostName } from "../src/dev/environment.vibe";

it("reads a console host however its name is cased", () => {
  expect(hostName("LOCALHOST:5173")).toBe("localhost");
  expect(hostName("localhost.:5173")).toBe("localhost");
  expect(hostName("[::1]:5173")).toBe("[::1]");
  expect(hostName("evil.example:5173")).toBe("evil.example");
});
