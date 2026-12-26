import { expect, test } from "vitest";
import { Textarea } from "../src/components/Textarea.tsx";

test("a textarea marked invalid stays invalid beside a caller aria-invalid", () => {
  const element = Textarea({ invalid: true, "aria-invalid": false }) as { props: Record<string, unknown> };
  expect(element.props["aria-invalid"]).toBe(true);
  const callerOnly = Textarea({ "aria-invalid": true }) as { props: Record<string, unknown> };
  expect(callerOnly.props["aria-invalid"]).toBe(true);
  const grammar = Textarea({ invalid: false, "aria-invalid": "grammar" }) as { props: Record<string, unknown> };
  expect(grammar.props["aria-invalid"]).toBe("grammar");
});
