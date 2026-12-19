import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Progress } from "../src/components/Progress.tsx";

test("progress falls back to a usable max and treats a NaN value as unknown", () => {
  const zeroMax = renderToStaticMarkup(<Progress value={50} max={0} aria-label="Upload" />);
  expect(zeroMax).toContain('aria-valuemax="100"');
  expect(zeroMax).toContain("scaleX(0.5)");
  const nanValue = renderToStaticMarkup(<Progress value={Number.NaN} aria-label="Upload" />);
  expect(nanValue).not.toContain("NaN");
  expect(nanValue).not.toContain("aria-valuenow");
});
