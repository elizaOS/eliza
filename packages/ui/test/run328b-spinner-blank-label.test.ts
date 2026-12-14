import { expect, test } from "vitest";
import { Spinner } from "../src/components/Spinner.tsx";

test("a spinner whose label is blank is still named", () => {
  const blank = Spinner({ label: "   " }) as { props: { "aria-label": string } };
  expect(blank.props["aria-label"]).toBe("Loading");
  const named = Spinner({ label: "Saving" }) as { props: { "aria-label": string } };
  expect(named.props["aria-label"]).toBe("Saving");
});
