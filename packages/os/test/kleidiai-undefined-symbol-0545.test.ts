import { expect, it } from "vitest";
import {
  ANDROID_ARM64_KLEIDIAI_SYMBOLS,
  missingKleidiAiSymbols,
} from "../android/local-inference/scripts/build-helpers/arm64-simd.ts";

it("reports a KleidiAI symbol that is only an undefined reference as missing", () => {
  const [first, ...rest] = ANDROID_ARM64_KLEIDIAI_SYMBOLS;
  const table = [
    `                 U ${first}`,
    ...rest.map((symbol, index) => `00000000000${index} T ${symbol}`),
  ].join("\n");
  expect(missingKleidiAiSymbols(table)).toEqual([first]);
  const linked = ANDROID_ARM64_KLEIDIAI_SYMBOLS.map(
    (symbol, index) => `00000000000${index} T ${symbol}`,
  ).join("\n");
  expect(missingKleidiAiSymbols(linked)).toEqual([]);
  expect(missingKleidiAiSymbols("")).toEqual([...ANDROID_ARM64_KLEIDIAI_SYMBOLS]);
});
