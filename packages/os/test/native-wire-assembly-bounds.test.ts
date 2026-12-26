// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { describe, expect, it } from "vitest";
import {
  BridgeError,
  encodeNativeMessage,
  MAX_ASSEMBLED_BYTES,
  NativeMessageAssembler,
} from "../browser/src/native-wire.mjs";

function chunk(id: string, index: number, count: number, bytes: number) {
  return {
    type: "chunk",
    id,
    index,
    count,
    data: btoa("x".repeat(bytes)),
  };
}

function expectKind(fn: () => unknown, kind: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BridgeError);
  expect((caught as BridgeError).kind).toBe(kind);
}

describe('native chunk assembly bounds (spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity")', () => {
  it("refuses a chunk count that cannot fit the assembled limit", () => {
    const assembler = new NativeMessageAssembler();
    const tooMany = Math.ceil(MAX_ASSEMBLED_BYTES / (16 * 1024)) + 1;
    expectKind(
      () => assembler.accept(chunk("huge", 0, tooMany, 16 * 1024)),
      "PAYLOAD_TOO_LARGE",
    );
    expect(assembler.pending.size).toBe(0);
  });

  it("refuses more incomplete transfers than the pending bound", () => {
    const assembler = new NativeMessageAssembler();
    for (let index = 0; index < 16; index += 1)
      expect(assembler.accept(chunk(`x-${index}`, 0, 2, 16 * 1024))).toBeNull();
    expectKind(
      () => assembler.accept(chunk("one-more", 0, 2, 16 * 1024)),
      "PAYLOAD_TOO_LARGE",
    );
    expect(assembler.pending.size).toBe(16);
  });

  it("refuses oversized and short non-final parts and evicts the transfer", () => {
    const assembler = new NativeMessageAssembler();
    expectKind(
      () => assembler.accept(chunk("big", 0, 2, 30_000)),
      "INVALID_REQUEST",
    );
    expectKind(
      () => assembler.accept(chunk("short", 0, 2, 100)),
      "INVALID_REQUEST",
    );
    expect(assembler.pending.size).toBe(0);
  });

  it("still round-trips a legitimate multi-chunk message", () => {
    const payload = { type: "result", id: "req-1", ok: true, data: "x".repeat(60_000) };
    const assembler = new NativeMessageAssembler();
    let result: unknown = null;
    for (const frame of encodeNativeMessage(payload)) result = assembler.accept(frame);
    expect(result).toEqual(payload);
    expect(assembler.pending.size).toBe(0);
  });
});
