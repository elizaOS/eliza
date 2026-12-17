import { describe, expect, it } from "vitest";
import { fileReceipt, prove } from "../../machine.ts";

describe("proven state copy", () => {
  it("keeps a regular expression usable when another event leads to it", () => {
    const pattern = /a+/g;
    const first = prove("ledger", pattern, { type: "credit" } as const);
    pattern.lastIndex = 2;
    const second = prove("ledger", pattern, { type: "reset" } as const);
    expect(second).not.toBe(pattern);
    expect(second).toBeInstanceOf(RegExp);
    expect(second.source).toBe("a+");
    expect(second.flags).toBe("g");
    expect(second.lastIndex).toBe(2);
    expect(second.test("aaa")).toBe(true);
    expect(fileReceipt("ledger", "posted", first).step).toBe("credit");
    expect(fileReceipt("ledger", "posted", second).step).toBe("reset");
  });
});
