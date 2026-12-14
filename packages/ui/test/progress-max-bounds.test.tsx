import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Progress } from "../src/components/Progress.tsx";

test("a max that cannot hold falls back to the default bound", () => {
  for (const max of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
    const html = renderToStaticMarkup(createElement(Progress, { value: 50, max, "aria-label": "work" }));
    expect(html).not.toContain("NaN");
    expect(html).toContain('aria-valuemax="100"');
    expect(html).toContain("scaleX(0.5)");
  }
});
