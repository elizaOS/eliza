import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Button } from "../src/components/Button.tsx";

test("a loading asChild button keeps its spinner inside the element it marks busy", () => {
  const html = renderToStaticMarkup(createElement(Button, { asChild: true, loading: true }, createElement("a", { href: "/save" }, "Save")));
  expect(html.indexOf("<a")).toBeLessThan(html.indexOf("<svg"));
  expect(html.indexOf("<svg")).toBeLessThan(html.indexOf("Save"));
  expect(html).toContain('aria-busy="true"');
});

test("a loading button keeps its spinner inside the button", () => {
  const html = renderToStaticMarkup(createElement(Button, { loading: true }, "Save"));
  expect(html.indexOf("<button")).toBeLessThan(html.indexOf("<svg"));
  expect(html.indexOf("<svg")).toBeLessThan(html.indexOf("Save"));
});
