// spec/os/browser/surface/commands.md, "Story: Command the browser only as named"
import { expect, it } from "vitest";
import { executeCommand, tabIdOf } from "../browser/src/commands.mjs";

it("a tab id in another spelling names no tab and a written id stands (spec/os/browser/surface/commands.md, 'Story: Command the browser only as named')", () => {
  expect(tabIdOf("12")).toBe(12);
  expect(tabIdOf("0")).toBe(0);
  expect(tabIdOf("1e3")).toBeUndefined();
  expect(tabIdOf("")).toBeUndefined();
  expect(tabIdOf("0x10")).toBeUndefined();
  expect(tabIdOf(" 12 ")).toBeUndefined();
  expect(tabIdOf("0012")).toBeUndefined();
  expect(tabIdOf(12)).toBeUndefined();
});

it("executeCommand refuses a numeric or respelled tab id before touching the browser (spec/os/browser/surface/commands.md, 'Story: Command the browser only as named')", async () => {
  const api = { tabs: { get: async () => { throw new Error("must not be called"); } } };
  await expect(executeCommand(api, { subaction: "close", id: 12 })).rejects.toThrowError(/tab id/);
  await expect(executeCommand(api, { subaction: "close", id: "0012" })).rejects.toThrowError(/tab id/);
});
