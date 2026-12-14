import { describe, expect, it } from "vitest";
import type { Found } from "../analyze.ts";
import { plan } from "../variants.ts";

const widget = (bounds: unknown): Found => ({
  name: "Widget",
  file: "Widget.tsx",
  line: 1,
  description: "",
  package: "ui",
  props: [{ name: "size", kind: "number", required: false }],
  meta: {
    file: "Widget.meta.ts",
    args: {},
    examples: {},
    states: {},
    bounds: { size: bounds },
    open: false,
    decorator: false,
    play: [],
    extra: [],
  },
  design: [],
  inherited: [],
});

describe("bounds stories", () => {
  it("refuses bounds that cannot hold, with the diagnostic", () => {
    for (const bounds of [[Number.NaN, 10], [0, Number.POSITIVE_INFINITY], [10, 1]]) {
      const planned = plan(widget(bounds), 10);
      expect(planned.diagnostics.join("\n")).toContain('`bounds` of "size" must be written out as two numbers');
      expect(planned.stories.map((story) => story.export)).not.toContain("SizeMin");
    }
  });
  it("still plans min and max stories from sound bounds", () => {
    const planned = plan(widget([0, 10]), 10);
    expect(planned.stories.map((story) => story.export)).toContain("SizeMin");
    expect(planned.stories.map((story) => story.export)).toContain("SizeMax");
  });
});
