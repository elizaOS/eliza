import { describe, expect, it } from "vitest";
import { isLoopbackHost } from "../../device-native.ts";

describe("isLoopbackHost", () => {
  it("calls no address with an octet past 255 loopback", () => {
    expect(isLoopbackHost("127.999.0.1")).toBe(false);
    expect(isLoopbackHost("127.256.0.1")).toBe(false);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
  });
});
