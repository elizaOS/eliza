// spec/localInference/speechRoute.md, "Story: Hear a reply on the admitted speech route"
import { describe, expect, it } from "vitest";
import { decodeWav, encodeWav } from "../src/wav.ts";

function buildWav(chunks: ReadonlyArray<{ readonly id: string; readonly payload: Uint8Array }>, riffSizeOverride?: number): Uint8Array {
  const padded = chunks.map((chunk) => ({
    id: chunk.id,
    payload: chunk.payload,
    pad: chunk.payload.byteLength % 2,
  }));
  const bodyLength = 4 + padded.reduce((sum, chunk) => sum + 8 + chunk.payload.byteLength + chunk.pad, 0);
  const out = new Uint8Array(8 + bodyLength);
  const view = new DataView(out.buffer);
  const writeAscii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, riffSizeOverride ?? bodyLength, true);
  writeAscii(8, "WAVE");
  let at = 12;
  for (const chunk of padded) {
    writeAscii(at, chunk.id);
    view.setUint32(at + 4, chunk.payload.byteLength, true);
    out.set(chunk.payload, at + 8);
    at += 8 + chunk.payload.byteLength + chunk.pad;
  }
  return out;
}

function pcm16Fmt(sampleRate: number): Uint8Array {
  const payload = new Uint8Array(16);
  const view = new DataView(payload.buffer);
  view.setUint16(0, 1, true);
  view.setUint16(2, 1, true);
  view.setUint32(4, sampleRate, true);
  view.setUint32(8, sampleRate * 2, true);
  view.setUint16(12, 2, true);
  view.setUint16(14, 16, true);
  return payload;
}

describe('WAV decoding validation (spec/localInference/speechRoute.md, "Story: Hear a reply on the admitted speech route")', () => {
  it("rejects WAV files whose declared RIFF size exceeds the buffer or falls short of chunks", () => {
    const valid = encodeWav({ sampleRate: 16000, samples: new Float32Array([0, 0.5, -0.5]) });
    const truncated = valid.slice();
    new DataView(truncated.buffer).setUint32(4, valid.byteLength + 100, true);
    expect(decodeWav(truncated)).toBeUndefined();

    const shortRiff = valid.slice();
    new DataView(shortRiff.buffer).setUint32(4, 36, true);
    expect(decodeWav(shortRiff)).toBeUndefined();

    const partialChunk = new Uint8Array(valid.byteLength + 3);
    partialChunk.set(valid);
    new DataView(partialChunk.buffer).setUint32(4, partialChunk.byteLength - 8, true);
    expect(decodeWav(partialChunk)).toBeUndefined();
    new DataView(partialChunk.buffer).setUint32(4, valid.byteLength - 8, true);
    expect(decodeWav(partialChunk)).toBeUndefined();
  });

  it("rejects PCM16 that declares or contains partial sample frames", () => {
    const oddData = buildWav([
      { id: "fmt ", payload: pcm16Fmt(16000) },
      { id: "data", payload: new Uint8Array([0, 0, 0x7f]) },
    ]);
    expect(decodeWav(oddData)).toBeUndefined();

    const badAlignment = pcm16Fmt(16000);
    new DataView(badAlignment.buffer).setUint16(12, 4, true);
    expect(decodeWav(buildWav([
      { id: "fmt ", payload: badAlignment },
      { id: "data", payload: new Uint8Array(4) },
    ]))).toBeUndefined();
  });

  it("rejects malformed fmt chunks shorter than 16 bytes even when another fmt chunk precedes them", () => {
    const badFmt = buildWav([
      { id: "fmt ", payload: pcm16Fmt(16000) },
      { id: "fmt ", payload: new Uint8Array(8) },
      { id: "data", payload: new Uint8Array([0, 0, 0, 0]) },
    ]);
    expect(decodeWav(badFmt)).toBeUndefined();
  });

  it("requires exactly one PCM format before the audio data", () => {
    const format = { id: "fmt ", payload: pcm16Fmt(16000) };
    const audio = { id: "data", payload: new Uint8Array(4) };
    for (const chunks of [[audio, format], [format, audio, format], [format, audio, audio]]) {
      expect(decodeWav(buildWav(chunks))).toBeUndefined();
    }
  });

  it("decodes PCM16 with extended format fields and padded metadata", () => {
    const sampleBytes = new Uint8Array(4);
    const view = new DataView(sampleBytes.buffer);
    view.setInt16(0, 16384, true);
    view.setInt16(2, -16384, true);
    const format = new Uint8Array(18);
    format.set(pcm16Fmt(24000));
    const withMetadata = buildWav([
      { id: "JUNK", payload: new Uint8Array([1]) },
      { id: "fmt ", payload: format },
      { id: "data", payload: sampleBytes },
      { id: "JUNK", payload: new Uint8Array([2]) },
    ]);
    const paddedBuffer = new Uint8Array(withMetadata.byteLength + 5);
    paddedBuffer.set(withMetadata, 5);
    const decoded = decodeWav(paddedBuffer.subarray(5));
    expect(decoded?.sampleRate).toBe(24000);
    expect(Array.from(decoded?.samples ?? [])).toEqual([0.5, -0.5]);

    const missingPad = withMetadata.slice(0, -1);
    new DataView(missingPad.buffer).setUint32(4, missingPad.byteLength - 8, true);
    expect(decodeWav(missingPad)).toBeUndefined();
  });
});
