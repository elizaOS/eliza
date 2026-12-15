import { expect, test } from "vitest";
import { Button } from "../src/components/Button.tsx";

test("a loading button stays busy beside a caller aria-busy", () => {
  const button = Button({ loading: true, "aria-busy": false, children: "Save" }) as unknown as { props: Record<string, unknown> };
  expect(button.props["aria-busy"]).toBe(true);
});
