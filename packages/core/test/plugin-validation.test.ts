import { describe, expect, it } from "vitest";
import { isValidPluginShape, resolvePluginsPromise, validatePlugin } from "../src/plugin.vibe";

describe("plugin validation guards", () => {
  it("rejects non-object, array, non-string name, and blank-name plugins", () => {
    expect(validatePlugin(null).isValid).toBe(false);
    expect(validatePlugin("not-an-object").isValid).toBe(false);
    expect(validatePlugin([]).isValid).toBe(false);
    expect(validatePlugin({ name: 123 }).isValid).toBe(false);
    expect(validatePlugin({ name: "   " }).isValid).toBe(false);

    expect(isValidPluginShape({ name: 123, description: "bad" })).toBe(false);
    expect(isValidPluginShape({ name: "   ", description: "bad" })).toBe(false);
    expect(isValidPluginShape([])).toBe(false);
  });

  it("rejects null, array, or non-object action, service, provider, and evaluator array entries", () => {
    expect(validatePlugin({ name: "demo", providers: [null] }).isValid).toBe(false);
    expect(validatePlugin({ name: "demo", providers: [[]] }).isValid).toBe(false);
    expect(validatePlugin({ name: "demo", evaluators: ["bad"] }).isValid).toBe(false);
    expect(validatePlugin({ name: "demo", evaluators: [[]] }).isValid).toBe(false);
    expect(validatePlugin({ name: "demo", actions: [[]] }).isValid).toBe(false);
    expect(validatePlugin({ name: "demo", services: [[]] }).isValid).toBe(false);
    expect(validatePlugin({ name: "demo", providers: [{ name: "p", get: async () => ({}) }] }).isValid).toBe(true);
  });

  it("resolvePluginsPromise skips non-string-named plugins cleanly without crashing", async () => {
    const resolved = await resolvePluginsPromise([{ name: 123 } as never]);
    expect(resolved).toEqual([]);
  });
});
