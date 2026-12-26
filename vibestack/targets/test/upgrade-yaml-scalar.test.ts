import { describe, expect, it } from "vitest";
import { formatYamlScalar } from "../../upgrade.ts";
describe("formatYamlScalar", () => {
  it("quotes a value YAML would read back as another type, or as nothing", () => {
    for (const v of ["", "null", "~", "true", "yes", "off", "1", "1.0", "-2", ".5", "1e3", "0x10", "---"])
      expect(formatYamlScalar(v)).toBe(JSON.stringify(v));
  });
  it("leaves an ordinary pin plain and still quotes punctuation", () => {
    expect(formatYamlScalar("^1.2.3")).toBe("^1.2.3");
    expect(formatYamlScalar("latest")).toBe("latest");
    expect(formatYamlScalar("a b")).toBe('"a b"');
  });
});
