import path from "node:path";
import { expect, it } from "vitest";
import {
  elizaVoiceBuildFlags,
  parseStageElizaVoiceArgs,
} from "../android/local-inference/scripts/build-helpers/elizavoice-build-flags.ts";

it("refuses an ABI that would place the build directory outside the cache root", () => {
  expect(parseStageElizaVoiceArgs(["--abi", "arm64-v8a"]).abi).toBe("arm64-v8a");
  expect(
    elizaVoiceBuildFlags({ abi: "x86_64", ffiExportsOnly: false, cacheRoot: "/cache" }).buildDir,
  ).toBe(path.join("/cache", "x86_64"));
  for (const abi of ["../outside", "a/b", "..", "", undefined]) {
    expect(() => parseStageElizaVoiceArgs(["--abi", abi])).toThrow("invalid --abi");
    expect(() =>
      elizaVoiceBuildFlags({ abi, ffiExportsOnly: true, cacheRoot: "/cache" }),
    ).toThrow("invalid --abi");
  }
  expect(() => parseStageElizaVoiceArgs(["--abi"])).toThrow("invalid --abi");
});
