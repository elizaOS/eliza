import { describe, expect, it } from "vitest";
import { pcm16Tone } from "../fixtures.ts";

describe("pcm16Tone finite guards", () => {
  it("rejects a non-finite frequency instead of emitting silent samples", () => {
    expect(() => pcm16Tone({ frequencyHz: Number.NaN })).toThrow(/frequencyHz must be a finite number/);
    expect(() => pcm16Tone({ frequencyHz: Number.POSITIVE_INFINITY })).toThrow(/frequencyHz must be a finite number/);
  });

  it("rejects a NaN amplitude and still clamps a finite one", () => {
    expect(() => pcm16Tone({ amplitude: Number.NaN })).toThrow(/amplitude must not be NaN/);
    expect(pcm16Tone({ amplitude: 2, durationMs: 10 }).length).toBe(320);
    expect(pcm16Tone({ frequencyHz: 0, durationMs: 10 }).every((byte) => byte === 0)).toBe(true);
  });
});
