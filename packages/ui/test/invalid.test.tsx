import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Checkbox } from "../src/components/Checkbox.tsx";
import { Input } from "../src/components/Input.tsx";
import { Textarea } from "../src/components/Textarea.tsx";

test("invalid wins over a caller aria-invalid=false, and a caller value survives when not invalid", () => {
  expect(renderToStaticMarkup(<Input invalid aria-invalid={false} aria-label="Email" />)).toContain('aria-invalid="true"');
  expect(renderToStaticMarkup(<Textarea invalid aria-invalid={false} aria-label="Notes" />)).toContain('aria-invalid="true"');
  expect(renderToStaticMarkup(<Checkbox invalid aria-invalid={false} aria-label="Agree" />)).toContain('aria-invalid="true"');
  expect(renderToStaticMarkup(<Input aria-invalid="grammar" aria-label="Email" />)).toContain('aria-invalid="grammar"');
});
