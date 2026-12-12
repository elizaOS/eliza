import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Skeleton } from "../src/components/Skeleton.tsx";

test("a Skeleton stays hidden from assistive technology", () => {
  expect(renderToStaticMarkup(<Skeleton aria-hidden={false} />)).toContain('aria-hidden="true"');
  expect(renderToStaticMarkup(<Skeleton />)).toContain('aria-hidden="true"');
});
