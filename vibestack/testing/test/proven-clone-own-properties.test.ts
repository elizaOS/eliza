import { describe, expect, it } from "vitest";
import { fileReceipt, prove } from "../../machine.ts";

describe("prove", () => {
  it("keeps own properties when it copies a state another event already led to", () => {
    const rows = Object.assign([1, 2], { total: 3 });
    const first = prove("spec", rows, { type: "go" });
    const second = prove("spec", rows, { type: "again" });
    expect(second).not.toBe(first);
    expect([...second]).toEqual([1, 2]);
    expect(second.total).toBe(3);
    expect(fileReceipt("spec", "effect", second).step).toBe("again");

    const byKey = Object.assign(new Map([["a", 1]]), { label: "x" });
    prove("spec", byKey, { type: "go" });
    const copied = prove("spec", byKey, { type: "again" });
    expect(copied).not.toBe(byKey);
    expect(copied.get("a")).toBe(1);
    expect(copied.label).toBe("x");
  });
});
