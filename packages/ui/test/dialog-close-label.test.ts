import { expect, test } from "vitest";
import { dialogCloseLabel } from "../src/components/Dialog.tsx";

test("a blank dialog close label falls back to the default name", () => {
  expect(dialogCloseLabel("")).toBe("Close");
  expect(dialogCloseLabel("   ")).toBe("Close");
  expect(dialogCloseLabel("Dismiss")).toBe("Dismiss");
});
