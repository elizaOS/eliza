import { expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Progress } from "../src/components/Progress.tsx";

test("a NaN value or an unusable max never renders a NaN bar", () => {
  const unknown = renderToStaticMarkup(<Progress aria-label="Upload" value={Number.NaN} />);
  expect(unknown).not.toContain("NaN");
  expect(unknown).toContain('data-state="indeterminate"');
  const zeroMax = renderToStaticMarkup(<Progress aria-label="Upload" value={5} max={0} />);
  expect(zeroMax).not.toContain("NaN");
  expect(zeroMax).toContain("scaleX(0.05)");
  const nanMax = renderToStaticMarkup(<Progress aria-label="Upload" value={25} max={Number.NaN} />);
  expect(nanMax).toContain("scaleX(0.25)");
  const half = renderToStaticMarkup(<Progress aria-label="Upload" value={50} />);
  expect(half).toContain("scaleX(0.5)");
});
