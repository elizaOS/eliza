import { expect, test } from "vitest";
import { hostName } from "../src/dev/environment.vibe";

test("a loopback host written with its root dot reads as itself", () => {
  expect(hostName("localhost.:5173")).toBe("localhost");
  expect(hostName("LOCALHOST.:5173")).toBe("localhost");
  expect(hostName("LocalHost:5173")).toBe("localhost");
  expect(hostName("127.0.0.1.:5173")).toBe("127.0.0.1");
  expect(hostName("[::1]:5173")).toBe("[::1]");
});
