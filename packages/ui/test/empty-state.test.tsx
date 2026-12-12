import { expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { EmptyState } from "../src/components/EmptyState.tsx";

test("a blank empty-state title renders no empty paragraph", () => {
  expect(renderToStaticMarkup(<EmptyState title="" />)).not.toContain("<p");
  expect(renderToStaticMarkup(<EmptyState title="   " />)).not.toContain("<p");
  expect(renderToStaticMarkup(<EmptyState title="No messages yet" />)).toContain("No messages yet");
});
