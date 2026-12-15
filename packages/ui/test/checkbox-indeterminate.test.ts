import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Checkbox } from "../src/components/Checkbox.tsx";

test("an indeterminate checkbox shows a dash instead of a check", () => {
  const html = renderToStaticMarkup(createElement(Checkbox, { "aria-label": "Select all", checked: "indeterminate" }));
  expect(html).toContain('data-state="indeterminate"');
  expect(html).toContain('d="M3 8h10"');
  expect(html).toContain("group-data-[state=indeterminate]:hidden");
  expect(html).toContain("data-[state=indeterminate]:bg-primary");
});

test("a checked checkbox still shows the check", () => {
  const html = renderToStaticMarkup(createElement(Checkbox, { "aria-label": "Gift wrap", checked: true }));
  expect(html).toContain('data-state="checked"');
  expect(html).toContain('d="m3 8.5 3.5 3.5 6.5-8"');
});
