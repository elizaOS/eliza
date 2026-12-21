// spec/nativeSharedTypes/index.md, "Story: Read the speech updates the platform actually delivered"
import { describe, expect, it } from "vitest";
import { browserRecognitionConstructor, changedSpeechResults } from "../src/index.vibe";
import {
  confidenceWord,
  readSpeechConstructors,
  readSpeechEventHead,
  readSpeechSegment,
  stabilityWord,
  transcriptWord,
} from "../src/speech-words.vibe";

class Standard {}
class Webkit {}

const segment = (transcript: unknown, confidence: unknown, isFinal: unknown = true) => ({
  isFinal,
  0: { transcript, confidence },
});

describe("native speech words", () => {
  it("reads every shipped constructor shape through the one reader", () => {
    expect(readSpeechConstructors({ SpeechRecognition: Standard, webkitSpeechRecognition: Webkit }))
      .toEqual({ standard: Standard, webkit: Webkit });
    expect(readSpeechConstructors({ SpeechRecognition: Standard }))
      .toEqual({ standard: Standard, webkit: undefined });
    expect(readSpeechConstructors({ webkitSpeechRecognition: Webkit }))
      .toEqual({ standard: undefined, webkit: Webkit });
    expect(readSpeechConstructors({})).toEqual({ standard: undefined, webkit: undefined });
    expect(browserRecognitionConstructor({ SpeechRecognition: Standard as never, webkitSpeechRecognition: Webkit as never }))
      .toBe(Standard);
    expect(browserRecognitionConstructor({ webkitSpeechRecognition: Webkit as never })).toBe(Webkit);
    expect(browserRecognitionConstructor({})).toBeUndefined();
  });

  it("a non-function constructor names no recognizer and shadows nothing", () => {
    expect(readSpeechConstructors({ SpeechRecognition: {}, webkitSpeechRecognition: Webkit }))
      .toEqual({ standard: undefined, webkit: Webkit });
    expect(readSpeechConstructors({ SpeechRecognition: "Standard", webkitSpeechRecognition: null }))
      .toEqual({ standard: undefined, webkit: undefined });
    for (const browser of [null, undefined, "window", 42]) {
      expect(readSpeechConstructors(browser)).toEqual({ standard: undefined, webkit: undefined });
    }
    expect(browserRecognitionConstructor({ SpeechRecognition: {} as never, webkitSpeechRecognition: Webkit as never }))
      .toBe(Webkit);
    expect(browserRecognitionConstructor(null as never)).toBeUndefined();
  });

  it("reads every shipped segment shape, trim and rounding included", () => {
    expect(transcriptWord("  hello eliza  ")).toBe("hello eliza");
    expect(transcriptWord("turn on lights")).toBe("turn on lights");
    // Joiner spelling is spelling, not decoration.
    expect(transcriptWord("family \u{1f468}\u200d\u{1f469}\u200d\u{1f467}"))
      .toBe("family \u{1f468}\u200d\u{1f469}\u200d\u{1f467}");
    expect(confidenceWord(0)).toBe(0);
    expect(confidenceWord(0.875)).toBe(875000);
    expect(confidenceWord(0.9123456)).toBe(912346);
    expect(confidenceWord(1)).toBe(1000000);
    expect(stabilityWord(true)).toBe("FinalSpeech");
    expect(stabilityWord(false)).toBe("InterimSpeech");
    expect(readSpeechSegment(segment("  hello eliza  ", 0.875, false)))
      .toEqual({ transcript: "hello eliza", stability: "InterimSpeech", confidenceMillionths: 875000 });
    expect(readSpeechSegment(segment("turn on lights", 0.9123456)))
      .toEqual({ transcript: "turn on lights", stability: "FinalSpeech", confidenceMillionths: 912346 });
  });

  it("refuses blank, invisible-carrying and non-string transcripts instead of cleaning them", () => {
    for (const word of ["", "   ", "\u200b", "\u2060", "hel\u200blo", "hello\u202e", "hello\ufeff", 42, null, undefined, true, {}]) {
      expect(transcriptWord(word)).toBeUndefined();
    }
  });

  it("refuses coerced and out-of-range confidences as written", () => {
    for (const word of [-0.1, 1.5, 1.0000004, -0.0000004, Number.NaN, Number.POSITIVE_INFINITY, "0.9", true, null, undefined]) {
      expect(confidenceWord(word)).toBeUndefined();
    }
  });

  it("a non-boolean final flag names no stability", () => {
    for (const word of ["false", "true", 1, 0, null, undefined]) {
      expect(stabilityWord(word)).toBeUndefined();
    }
    expect(readSpeechSegment(segment("hello", 0.9, "false"))).toBeUndefined();
  });

  it("one malformed result drops only itself, never the batch", () => {
    for (const entry of [null, undefined, "x", { isFinal: true }, { isFinal: true, 0: null },
      segment(42, 0.9), segment("hello", "0.9")]) {
      expect(readSpeechSegment(entry)).toBeUndefined();
    }
    const event = {
      resultIndex: 0,
      results: {
        length: 3,
        0: segment("hello", 0.9),
        1: segment(42, 0.9),
        2: segment("world", 0.5, false),
      },
    };
    expect(changedSpeechResults(event as never)).toEqual([
      { transcript: "hello", stability: "FinalSpeech", confidenceMillionths: 900000 },
      { transcript: "world", stability: "InterimSpeech", confidenceMillionths: 500000 },
    ]);
  });

  it("a missing event or list, or a length/index that does not count, delivers nothing", () => {
    const results = { length: 1, 0: segment("hello", 1) };
    expect(readSpeechEventHead({ results, resultIndex: 0 }))
      .toEqual({ results, resultIndex: 0, length: 1 });
    for (const event of [null, undefined, "x", { resultIndex: 0 }, { resultIndex: 0, results: null },
      { resultIndex: -1, results }, { resultIndex: 0.5, results }, { resultIndex: "0", results },
      { resultIndex: 0, results: { length: -1 } }, { resultIndex: 0, results: { length: 1.5 } }]) {
      expect(readSpeechEventHead(event)).toBeUndefined();
      expect(changedSpeechResults(event as never)).toEqual([]);
    }
  });

  it("reads platform prototype accessors once, so a flipping getter cannot split the verdict", () => {
    let reads = 0;
    const flipping: Record<string, unknown> = { 0: { transcript: "hi", confidence: 0.5 } };
    Object.defineProperty(flipping, "isFinal", { get: () => (++reads === 1 ? true : "false") });
    expect(readSpeechSegment(flipping))
      .toEqual({ transcript: "hi", stability: "FinalSpeech", confidenceMillionths: 500000 });
    expect(reads).toBe(1);

    class Alternative {
      get transcript() { return " hi "; }
      get confidence() { return 0.25; }
    }
    class Result {
      get isFinal() { return true; }
      get 0() { return new Alternative(); }
    }
    expect(readSpeechSegment(new Result()))
      .toEqual({ transcript: "hi", stability: "FinalSpeech", confidenceMillionths: 250000 });
  });
});
