import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Checkbox } from "../src/components/Checkbox.tsx";
import { Input } from "../src/components/Input.tsx";
import { Textarea } from "../src/components/Textarea.tsx";

test("an invalid field stays aria-invalid even when the caller also passes aria-invalid", () => {
  const input = renderToStaticMarkup(createElement(Input, { invalid: true, "aria-invalid": false }));
  const textarea = renderToStaticMarkup(createElement(Textarea, { invalid: true, "aria-invalid": false }));
  const checkbox = renderToStaticMarkup(createElement(Checkbox, { invalid: true, "aria-invalid": false }));
  expect(input).toContain('aria-invalid="true"');
  expect(textarea).toContain('aria-invalid="true"');
  expect(checkbox).toContain('aria-invalid="true"');
});

test("a field that is not invalid keeps the caller's aria-invalid", () => {
  const input = renderToStaticMarkup(createElement(Input, { "aria-invalid": "grammar" }));
  expect(input).toContain('aria-invalid="grammar"');
});
