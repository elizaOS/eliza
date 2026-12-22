import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Progress } from "../src/components/Progress.tsx";
import { Skeleton } from "../src/components/Skeleton.tsx";
import { Spinner } from "../src/components/Spinner.tsx";

test("loading animation stops for a person who prefers reduced motion", () => {
  expect(renderToStaticMarkup(createElement(Spinner))).toContain("motion-reduce:animate-none");
  expect(renderToStaticMarkup(createElement(Skeleton))).toContain("motion-reduce:animate-none");
  const progress = renderToStaticMarkup(createElement(Progress, { value: null, "aria-label": "Upload" }));
  expect(progress).toContain("motion-reduce:animate-none");
  expect(progress).toContain("motion-reduce:transition-none");
});
