import { describe, expect, it } from "vitest";
import { cloneModelRequestGraph } from "../src/runtime/model-dispatch.vibe";

describe("cloneModelRequestGraph __proto__ safety", () => {
  it("preserves own __proto__ keys as data properties without mutating prototype chain", () => {
    const input = JSON.parse('{"__proto__":{"polluted":true},"prompt":"hello"}') as Record<string, unknown>;
    const cloned = cloneModelRequestGraph(input);

    expect(Object.getPrototypeOf(cloned)).toBe(Object.prototype);
    expect(Object.hasOwn(cloned, "__proto__")).toBe(true);
    expect("polluted" in cloned).toBe(false);
    expect((cloned as Record<string, unknown>).prompt).toBe("hello");
    expect(Object.getOwnPropertyDescriptor(cloned, "__proto__")?.value).toEqual({ polluted: true });
  });
});
