import { describe, expect, it } from "vitest";
import { plainText } from "../../scan.ts";

describe("plainText", () => {
  it("reads text past the letter E and refuses a NEL break", () => {
    expect(plainText("spec.md", "Hello E\n")).toBe("Hello E\n");
    expect(() => plainText("spec.md", "a\u0085b")).toThrow(/line breaks other than/);
  });
});
