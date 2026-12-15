import { expect, test } from "vitest";
import { Input } from "../src/components/Input.tsx";

test("an invalid input stays invalid beside a caller aria-invalid", () => {
  const field = Input({ invalid: true, "aria-invalid": false }) as unknown as { props: Record<string, unknown> };
  expect(field.props["aria-invalid"]).toBe(true);
});

test("a caller-only aria-invalid survives when invalid is unset", () => {
  const callerOnly = Input({ "aria-invalid": true }) as unknown as { props: Record<string, unknown> };
  expect(callerOnly.props["aria-invalid"]).toBe(true);
  const callerFalse = Input({ invalid: false, "aria-invalid": "false" }) as unknown as { props: Record<string, unknown> };
  expect(callerFalse.props["aria-invalid"]).toBe("false");
  const neither = Input({}) as unknown as { props: Record<string, unknown> };
  expect(neither.props["aria-invalid"]).toBeUndefined();
});
