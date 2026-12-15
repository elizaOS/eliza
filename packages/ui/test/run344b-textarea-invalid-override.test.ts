import { expect, test } from "vitest";
import { Textarea } from "../src/components/Textarea.tsx";

test("a textarea marked invalid stays invalid beside a caller aria-invalid", () => {
  const element = Textarea({ invalid: true, "aria-invalid": false }) as { props: Record<string, unknown> };
  expect(element.props["aria-invalid"]).toBe(true);
});
