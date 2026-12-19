import { expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Checkbox } from "../src/components/Checkbox.tsx";

test("an indeterminate Checkbox shows a dash, not a check", () => {
  const mixed = renderToStaticMarkup(<Checkbox aria-label="Select all" checked="indeterminate" />);
  expect(mixed).toContain('data-state="indeterminate"');
  expect(mixed).toContain('d="m4 8h8"');
  expect(mixed).toContain("group-data-[state=indeterminate]:hidden");
  const checked = renderToStaticMarkup(<Checkbox aria-label="Select all" checked />);
  expect(checked).toContain('d="m3 8.5 3.5 3.5 6.5-8"');
  const unchecked = renderToStaticMarkup(<Checkbox aria-label="Select all" checked={false} />);
  expect(unchecked).not.toContain('d="m4 8h8"');
});
