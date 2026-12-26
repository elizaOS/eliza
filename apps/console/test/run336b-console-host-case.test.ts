import { expect, test } from "vitest";
import { hostName } from "../src/dev/environment.vibe";

test("a loopback host is read however its case is written", () => {
  expect(hostName("LOCALHOST:3000")).toBe("localhost");
  expect(hostName("localhost.:3000")).toBe("localhost");
  expect(hostName("[::1]:3000")).toBe("[::1]");
});
