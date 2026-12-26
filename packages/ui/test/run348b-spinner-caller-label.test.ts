import { expect, test } from "vitest";
import { Spinner } from "../src/components/Spinner.tsx";

test("a spinner keeps its name when the caller passes a blank aria-label", () => {
  const blank = Spinner({ "aria-label": "  " }) as { props: Record<string, unknown> };
  expect(blank.props["aria-label"]).toBe("Loading");
  const named = Spinner({ "aria-label": "Saving" }) as { props: Record<string, unknown> };
  expect(named.props["aria-label"]).toBe("Saving");
  const blankLabel = Spinner({ label: "  " }) as { props: Record<string, unknown> };
  expect(blankLabel.props["aria-label"]).toBe("Loading");
  const bothBlank = Spinner({ label: "", "aria-label": " " }) as { props: Record<string, unknown> };
  expect(bothBlank.props["aria-label"]).toBe("Loading");
});
