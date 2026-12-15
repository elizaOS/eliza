import { describe, expect, it } from "vitest";
import type { Found } from "../analyze.ts";
import { plan } from "../variants.ts";

const component = (bounds: Record<string, unknown>): Found => ({
  name: "Gauge",
  file: "Gauge.tsx",
  line: 1,
  description: "",
  package: "app",
  props: [{ name: "value", kind: "number", required: true }],
  meta: {
    file: "Gauge.meta.tsx",
    args: {},
    examples: {},
    states: {},
    bounds,
    open: false,
    decorator: false,
    play: [],
    extra: [],
  },
  design: [],
  inherited: [],
});

describe("plan bounds", () => {
  it("refuses a non-finite bound instead of writing it as null", () => {
    for (const bound of [[Number.NaN, 10], [0, Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY, 0]]) {
      const planned = plan(component({ value: bound }), 12);
      expect(planned.diagnostics).toEqual([
        'Gauge: `bounds` of "value" must be written out as two finite numbers, `[least, greatest]`, in Gauge.meta.tsx',
      ]);
      expect(planned.stories.map((story) => story.export)).not.toContain("ValueMin");
      expect(planned.base).toContain("value: 0");
    }
  });
  it("still plans min and max stories for a finite bound", () => {
    const planned = plan(component({ value: [2, 9] }), 12);
    expect(planned.diagnostics).toEqual([]);
    expect(planned.stories.map((story) => story.export)).toContain("ValueMin");
    expect(planned.stories.map((story) => story.export)).toContain("ValueMax");
    expect(planned.base).toContain("value: 2");
  });
});
