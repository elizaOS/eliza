// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { expect, it } from "vitest";
import { validLabel } from "../browser/src/task-guidance.mjs";

it("a label carrying a bidi override or control is refused and plain label text stands (spec/os/browser/chromium.md, 'Story: Use the owned browser only with its expected identity')", () => {
  expect(validLabel({ detail: "Open settings", tone: "instruction" })).toBe(true);
  expect(validLabel({ detail: "Open \u202Esettings", tone: "instruction" })).toBe(false);
  expect(validLabel({ tone: "offer", answers: [{ id: "yes", kind: "primary", text: "Yes" }, { id: "no", kind: "secondary", text: "No" }] })).toBe(true);
  expect(validLabel({ tone: "offer", answers: [{ id: "yes", kind: "primary", text: "Ye\u0007s" }] })).toBe(false);
});
