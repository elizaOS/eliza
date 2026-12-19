import { describe, expect, it } from "vitest";
import { plainText, scanSpec } from "../../scan.ts";

describe("plainText byte order mark", () => {
  it("reads plain text as before", () => {
    expect(plainText("spec/order.md", "## Order\r\n")).toBe("## Order\n");
  });
  it("drops a leading BOM so the first heading is a heading", () => {
    const plain = plainText("spec/order.md", "\uFEFF## Order\n");
    expect(plain).toBe("## Order\n");
    expect(scanSpec(plain)[0]?.kind).toBe("story");
  });
});
