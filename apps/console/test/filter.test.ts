// spec/console/index.md, "Story: See each saved change reach my running agent"
import { expect, test } from "vitest";
import { reportMatchesFilter } from "../src/filter.ts";

test("the filter matches without case, across name, tag, and detail", () => {
  expect(reportMatchesFilter("myplugin", "MyPlugin", "SwapDone", "generation 2")).toBe(true);
  expect(reportMatchesFilter("SWAP", "MyPlugin", "SwapDone", "generation 2")).toBe(true);
  expect(reportMatchesFilter("generation", "MyPlugin", "SwapDone", "generation 2")).toBe(true);
  expect(reportMatchesFilter("other", "MyPlugin", "SwapDone", "generation 2")).toBe(false);
  expect(reportMatchesFilter("  ", "MyPlugin")).toBe(true);
});
