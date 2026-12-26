import { describe, expect, it } from "vitest";
import { codeOf } from "../../parse.ts";

describe("codeOf doc comments", () => {
  it("keeps a /// doc comment but drops a //// ordinary comment", () => {
    expect(codeOf("/// documented\nval x = 1\n//// not documentation\nval y = 2\n"))
      .toBe("/// documented val x = 1 val y = 2");
  });
  it("still drops // comments and keeps code after a doc comment", () => {
    expect(codeOf("// plain\n/// doc\nval x = 1 // trailing\n")).toBe("/// doc val x = 1");
  });
});
