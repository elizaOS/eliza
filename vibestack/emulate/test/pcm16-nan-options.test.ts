import { describe, expect, it } from "vitest";
import { pcm16Tone } from "../fixtures.ts";

describe("pcm16Tone NaN options", () => {
  it("rejects a NaN amplitude instead of returning silence", () => {
    expect(() => pcm16Tone({ amplitude: Number.NaN })).toThrow(/amplitude/);
  });

  it("rejects a NaN frequency instead of returning silence", () => {
    expect(() => pcm16Tone({ frequencyHz: Number.NaN })).toThrow(/frequencyHz/);
  });
});
