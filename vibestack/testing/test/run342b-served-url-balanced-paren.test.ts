import { describe, expect, it } from "vitest";
import { servedAt } from "../../util.ts";

describe("served url extraction", () => {
  it("keeps a balanced closing paren and drops an unmatched one", () => {
    expect(servedAt("Local: http://localhost:5173/path_(foo)")).toBe("http://localhost:5173/path_(foo)");
    expect(servedAt("(http://localhost:5173/)")).toBe("http://localhost:5173/");
  });
});
