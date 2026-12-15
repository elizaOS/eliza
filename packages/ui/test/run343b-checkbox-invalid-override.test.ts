import { expect, test } from "vitest";
import { Checkbox } from "../src/components/Checkbox.tsx";

test("a checkbox marked invalid stays invalid beside a caller aria-invalid", () => {
  const element = Checkbox({ invalid: true, "aria-invalid": false }) as { props: Record<string, unknown> };
  expect(element.props["aria-invalid"]).toBe(true);
  const callerMarked = Checkbox({ "aria-invalid": true }) as { props: Record<string, unknown> };
  expect(callerMarked.props["aria-invalid"]).toBe(true);
  const callerGrammar = Checkbox({ "aria-invalid": "grammar" }) as { props: Record<string, unknown> };
  expect(callerGrammar.props["aria-invalid"]).toBe("grammar");
});
