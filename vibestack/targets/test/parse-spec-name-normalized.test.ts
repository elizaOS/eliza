import { describe, expect, it } from "vitest";
import { specName } from "../../parse.ts";

describe("specName path spelling", () => {
  it("names plain paths as before", () => {
    expect(specName("spec/order.md")).toBe("order");
    expect(specName("spec/billing/orderBook.md")).toBe("billing__orderBook");
    expect(specName("spec/billing/index.md")).toBe("billing");
    expect(specName("std/machine.md")).toBe("machine");
  });
  it("names the same spec however its path is spelled", () => {
    expect(specName("./spec//order.md")).toBe("order");
    expect(specName("spec/./billing//orderBook.md")).toBe("billing__orderBook");
    expect(specName("spec/order.md", "./spec/")).toBe("order");
  });
});
