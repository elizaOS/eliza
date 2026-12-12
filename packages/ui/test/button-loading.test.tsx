import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Button } from "../src/components/Button.tsx";

test("loading wins over a caller aria-busy=false, and a caller value survives when not loading", () => {
  expect(renderToStaticMarkup(<Button loading aria-busy={false}>Save</Button>)).toContain('aria-busy="true"');
  expect(renderToStaticMarkup(<Button aria-busy={true}>Save</Button>)).toContain('aria-busy="true"');
  expect(renderToStaticMarkup(<Button>Save</Button>)).not.toContain("aria-busy");
});
