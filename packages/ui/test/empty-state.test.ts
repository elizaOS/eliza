import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { EmptyState } from "../src/components/EmptyState.tsx";

test("the decorative empty-state icon is hidden and inert", () => {
  const html = renderToStaticMarkup(
    createElement(EmptyState, { title: "Nothing here", icon: createElement("a", { href: "/hidden" }, "hidden link") }),
  );
  expect(html).toContain('aria-hidden="true"');
  expect(html).toContain("inert");
});
