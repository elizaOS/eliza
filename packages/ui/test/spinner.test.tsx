import { expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Spinner } from "../src/components/Spinner.tsx";

test("a blank spinner label still names what is loading", () => {
  expect(renderToStaticMarkup(<Spinner label="" />)).toContain('aria-label="Loading"');
  expect(renderToStaticMarkup(<Spinner label="   " />)).toContain('aria-label="Loading"');
  expect(renderToStaticMarkup(<Spinner label="Saving" />)).toContain('aria-label="Saving"');
  expect(renderToStaticMarkup(<Spinner />)).toContain('aria-label="Loading"');
});
