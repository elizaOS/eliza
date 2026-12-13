// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { expect, it } from "vitest";
import { NativeMessageAssembler } from "../browser/src/native-wire.mjs";

it("a transfer naming a hundred thousand chunks is refused and a small one assembles (spec/os/browser/chromium.md, 'Story: Use the owned browser only with its expected identity')", () => {
  const assembler = new NativeMessageAssembler();
  expect(() => assembler.accept({ type: "chunk", id: "x", index: 0, count: 100000, data: "" })).toThrow();
  const body = btoa(JSON.stringify({ ok: true }));
  expect(assembler.accept({ type: "chunk", id: "y", index: 0, count: 1, data: body })).toEqual({ ok: true });
});
