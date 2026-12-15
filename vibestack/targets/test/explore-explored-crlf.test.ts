import { describe, expect, it } from "vitest";
import { explored } from "../../explore.ts";

describe("explored", () => {
  it("reads a violated property from CRLF output", () => {
    const result = explored(2, "00:01.234 click\r\nmyProp was violated:\r\nTest finished\r\n", "", false);
    expect(result.kind).toBe("broke");
    if (result.kind === "broke") expect(result.properties).toEqual(["myProp"]);
  });
  it("still reads LF output and a held run", () => {
    const result = explored(2, "myProp was violated:\nTest finished\n", "", false);
    expect(result.kind).toBe("broke");
    expect(explored(0, "00:01.234 click\r\n", "", false)).toEqual({ kind: "held", actions: 1 });
  });
});
