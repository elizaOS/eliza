// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { describe, expect, it } from "vitest";
import {
  BridgeError,
  encodeNativeMessage,
  NativeMessageAssembler,
  NativeMessageSender,
  serializeCompleteMessage,
} from "../browser/src/native-wire.mjs";

function expectInvalidRequest(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BridgeError);
  expect((caught as BridgeError).kind).toBe("INVALID_REQUEST");
}

describe('native browser wire framing and chunk assembly (spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity")', () => {
  it("rejects non-JSON-serializable values in serializeCompleteMessage and encodeNativeMessage", () => {
    expectInvalidRequest(() => serializeCompleteMessage(undefined));
    expectInvalidRequest(() => encodeNativeMessage(undefined));
    expectInvalidRequest(() => serializeCompleteMessage({ x: 10n }));
    expectInvalidRequest(() => encodeNativeMessage({ x: 10n }));
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expectInvalidRequest(() => serializeCompleteMessage(circular));
    expectInvalidRequest(() => encodeNativeMessage(circular));
  });

  it("rejects malformed base64 chunks with BridgeError INVALID_REQUEST and evicts the pending transfer", () => {
    const assembler = new NativeMessageAssembler();
    expectInvalidRequest(() =>
      assembler.accept({ type: "chunk", id: "xfer-1", index: 0, count: 2, data: "!!!not-base64!!!" }),
    );
    const valid = btoa(JSON.stringify({ ok: true }));
    const assembled = assembler.accept({ type: "chunk", id: "xfer-1", index: 0, count: 1, data: valid });
    expect(assembled).toEqual({ ok: true });
  });

  it("rejects invalid UTF-8 and malformed JSON reassembled payloads with BridgeError INVALID_REQUEST", () => {
    const assembler = new NativeMessageAssembler();
    expectInvalidRequest(() =>
      assembler.accept({ type: "chunk", id: "bad-utf8", index: 0, count: 1, data: btoa("\xff\xfe") }),
    );
    expectInvalidRequest(() =>
      assembler.accept({ type: "chunk", id: "bad-json", index: 0, count: 1, data: btoa("{broken") }),
    );
  });

  it("round-trips multi-chunk native messages exceeding MAX_NATIVE_BYTES", () => {
    const payload = { type: "result", id: "req-1", ok: true, data: "x".repeat(60_000) };
    const frames = encodeNativeMessage(payload);
    expect(frames.length > 1).toBe(true);
    const assembler = new NativeMessageAssembler();
    let result: unknown = null;
    for (const frame of frames) {
      result = assembler.accept(frame);
    }
    expect(result).toEqual(payload);
  });

  it("consumes a duplicate or late chunk acknowledgement instead of failing the transport", async () => {
    const posted: { type?: string; id?: string; index?: number }[] = [];
    const sender = new NativeMessageSender((frame) => {
      const postedFrame = frame as { type?: string; id?: string; index?: number };
      posted.push(postedFrame);
      if (postedFrame.type === "chunk") {
        queueMicrotask(() =>
          sender.acceptAcknowledgement({ type: "chunk-ack", id: postedFrame.id, index: postedFrame.index }),
        );
      }
    });
    await sender.send({ type: "result", id: "req-ack", ok: true, data: "x".repeat(60_000) });
    const first = posted.find((frame) => frame.type === "chunk");
    expect(first).toBeDefined();
    expect(sender.acceptAcknowledgement({ type: "chunk-ack", id: first?.id, index: first?.index })).toBe(true);
    expect(sender.acceptAcknowledgement({ type: "chunk-ack", id: "never-sent", index: 0 })).toBe(true);
    expectInvalidRequest(() => sender.acceptAcknowledgement({ type: "chunk-ack", id: 1, index: 0 }));
  });
});
