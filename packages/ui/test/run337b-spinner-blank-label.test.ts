import { expect, test } from "vitest";
import { Spinner } from "../src/components/Spinner.tsx";

test("a blank spinner label still names the loading status", () => {
  const blank = Spinner({ label: "  " }) as unknown as { props: Record<string, unknown> };
  expect(blank.props["aria-label"]).toBe("Loading");
  const named = Spinner({ label: "Saving" }) as unknown as { props: Record<string, unknown> };
  expect(named.props["aria-label"]).toBe("Saving");
});
