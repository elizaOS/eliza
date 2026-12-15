import { expect, test } from "vitest";
import { Input } from "../src/components/Input.tsx";

test("an invalid input stays invalid beside a caller aria-invalid", () => {
  const field = Input({ invalid: true, "aria-invalid": false }) as unknown as { props: Record<string, unknown> };
  expect(field.props["aria-invalid"]).toBe(true);
});
