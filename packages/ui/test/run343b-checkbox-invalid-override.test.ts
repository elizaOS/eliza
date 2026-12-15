import { expect, test } from "vitest";
import { Checkbox } from "../src/components/Checkbox.tsx";

test("a checkbox marked invalid stays invalid beside a caller aria-invalid", () => {
  const element = Checkbox({ invalid: true, "aria-invalid": false }) as { props: Record<string, unknown> };
  expect(element.props["aria-invalid"]).toBe(true);
});
