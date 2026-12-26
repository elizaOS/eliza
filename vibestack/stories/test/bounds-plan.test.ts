import { describe, expect, it } from "vitest";
import { plan } from "../variants.ts";

const found = (bounds: Record<string, unknown>) => ({
  name: "Meter", file: "src/Meter.tsx", line: 1, description: "", package: "@fixture/kit",
  props: [{ name: "count", kind: "number", required: true }],
  meta: { file: "src/Meter.meta.tsx", args: {}, examples: {}, states: {}, bounds, open: false, decorator: false, play: [], extra: [] },
  design: [], inherited: [],
}) as never;

describe("plan bounds", () => {
  it("names a bound that is not a least and a greatest instead of storying it", () => {
    for (const bounds of [{ count: [10, 1] }, { count: [Number.NaN, 1] }, { count: [0, Number.POSITIVE_INFINITY] }]) {
      const planned = plan(found(bounds), 10);
      expect(planned.diagnostics.join("\n")).toContain("must be written out as two numbers");
      expect(planned.stories.map((story) => story.export)).not.toContain("CountMin");
      expect(planned.stories.map((story) => story.export)).not.toContain("CountMax");
    }
  });

  it("still stories a bound that is a least and a greatest", () => {
    const planned = plan(found({ count: [1, 10] }), 10);
    expect(planned.stories.map((story) => story.export)).toContain("CountMin");
    expect(planned.stories.map((story) => story.export)).toContain("CountMax");
  });
});
