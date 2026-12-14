// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { describe, expect, it } from "vitest";
import { BridgeError, NativeMessageAssembler } from "../browser/src/native-wire.mjs";

describe("native chunk assembly bounds (spec/os/browser/chromium.md)", () => {
  it("refuses an unbounded chunk count, an oversized part and too many pending transfers", () => {
    const assembler = new NativeMessageAssembler();
    expect(() => assembler.accept({ type: "chunk", id: "a", index: 0, count: 1000000000, data: btoa("{}") })).toThrow(BridgeError);
    const big = btoa("x".repeat(20000));
    expect(() => assembler.accept({ type: "chunk", id: "b", index: 0, count: 2, data: big })).toThrow(BridgeError);
    for (let i = 0; i < 16; i++) {
      assembler.accept({ type: "chunk", id: `t${i}`, index: 0, count: 2, data: btoa("{") });
    }
    expect(() => assembler.accept({ type: "chunk", id: "one-too-many", index: 0, count: 2, data: btoa("{") })).toThrow(BridgeError);
  });
});
