import { describe, expect, it } from "vitest";
import { servedAt } from "../../util.ts";

describe("servedAt", () => {
  it("reads the address out of an OSC 8 hyperlink", () => {
    const line = "\u001b]8;;http://localhost:3000/\u0007http://localhost:3000/\u001b]8;;\u0007";
    expect(servedAt(line)).toBe("http://localhost:3000/");
    expect(servedAt("ready at http://127.0.0.1:5173/")).toBe("http://127.0.0.1:5173/");
  });
});
