// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { expect, it } from "vitest";
import { NativeMessageAssembler } from "../browser/src/native-wire.mjs";

it("a transfer naming a hundred thousand chunks is refused and a small one assembles (spec/os/browser/chromium.md, 'Story: Use the owned browser only with its expected identity')", () => {
  const assembler = new NativeMessageAssembler();
  expect(() => assembler.accept({ type: "chunk", id: "x", index: 0, count: 100000, data: "" })).toThrow();
  const body = btoa(JSON.stringify({ ok: true }));
  expect(assembler.accept({ type: "chunk", id: "y", index: 0, count: 1, data: body })).toEqual({ ok: true });
  const capped = new NativeMessageAssembler();
  for (let i = 0; i < 16; i++) capped.accept({ type: "chunk", id: `p${i}`, index: 0, count: 2, data: i === 0 ? btoa("{"ok":") : body });
  expect(() => capped.accept({ type: "chunk", id: "new", index: 0, count: 2, data: body })).toThrow();
  expect(capped.accept({ type: "chunk", id: "single", index: 0, count: 1, data: body })).toEqual({ ok: true });
  expect(capped.accept({ type: "chunk", id: "p0", index: 1, count: 2, data: btoa("true}") })).toEqual({ ok: true });
});
