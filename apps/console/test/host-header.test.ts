// spec/console/index.md, "The proxy adds the bearer only for a same-origin caller holding the console session"
import { expect, it } from "vitest";
import { hostName } from "../src/dev/environment.vibe";

it("hostName rejects malformed suffixes and invalid ports on loopback Host headers", () => {
  expect(hostName("localhost")).toBe("localhost");
  expect(hostName("localhost:5173")).toBe("localhost");
  expect(hostName("127.0.0.1")).toBe("127.0.0.1");
  expect(hostName("127.0.0.1:8080")).toBe("127.0.0.1");
  expect(hostName("[::1]")).toBe("[::1]");
  expect(hostName("[::1]:5173")).toBe("[::1]");
  expect(hostName("[::1]:65535")).toBe("[::1]");

  for (const malformed of [
    "[::1].evil.com",
    "[::1]@evil.com",
    "[::1]:evil",
    "[::1]:0",
    "[::1]:70000",
    "[::1]:5173:80",
    "[::1",
    "localhost:evil.com",
    "localhost:5173:evil",
    "localhost:",
    "localhost:0",
    "localhost:65536",
    "127.0.0.1:notaport",
    undefined,
  ]) {
    expect(hostName(malformed), String(malformed)).toBe("");
  }
});
