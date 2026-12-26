import { describe, expect, it } from "vitest";
import { whileUnreachable } from "../boat.ts";

describe("whileUnreachable name resolution", () => {
  it("tries again when the network cannot resolve a name yet", async () => {
    let calls = 0;
    const result = await whileUnreachable(async () => {
      calls += 1;
      if (calls === 1) throw new Error("getaddrinfo ENOTFOUND boat.dev");
      return "reached";
    });
    expect(result).toBe("reached");
    expect(calls).toBe(2);
  });

  it("still throws a failure that is not the network at once", async () => {
    let calls = 0;
    await expect(whileUnreachable(async () => {
      calls += 1;
      throw new Error("sandbox not found");
    })).rejects.toThrow("sandbox not found");
    expect(calls).toBe(1);
  });
});
