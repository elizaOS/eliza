import { describe, expect, it } from "vitest";
import { pcm16Tone } from "../fixtures.ts";

describe("pcm16Tone non-finite options", () => {
  it("rejects a non-finite frequency or amplitude instead of emitting silence", () => {
    expect(() => pcm16Tone({ frequencyHz: Number.NaN })).toThrow(/frequencyHz must be a finite number/);
    expect(() => pcm16Tone({ frequencyHz: Number.POSITIVE_INFINITY })).toThrow(/frequencyHz must be a finite number/);
    expect(() => pcm16Tone({ amplitude: Number.NaN })).toThrow(/amplitude must be a finite number/);
    expect(pcm16Tone({ frequencyHz: 440, amplitude: 0.25 }).byteLength).toBeGreaterThan(0);
  });
});
