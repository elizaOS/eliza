// The tools' own tests: vibestack/{testing,emulate,qa,stories,design,remote,targets}/test.
import { spawnSync } from "node:child_process";
import { project } from "./vibestack/testing/vitest.ts";

const hasTool = (cmd: string) => spawnSync(cmd, ["--version"], { stdio: "ignore" }).status === 0;
const hasRust = hasTool("cargo") && hasTool("rustc");
const hasPythonTools = hasTool("ruff") && hasTool("pytest");
const hasSwift = hasTool("swiftc");
const targetTests = [
  "vibestack/targets/test/config.test.ts",
  "vibestack/targets/test/conform-oracle.test.ts",
  "vibestack/targets/test/core-perf.test.ts",
  "vibestack/targets/test/dafny-direct.test.ts",
  "vibestack/targets/test/device-native.test.ts",
  "vibestack/targets/test/doctor-upgrade.test.ts",
  "vibestack/targets/test/lint-polyglot.test.ts",
  "vibestack/targets/test/num-and-maps.test.ts",
  "vibestack/targets/test/solana.test.ts",
  "vibestack/targets/test/solidity.test.ts",
  "vibestack/targets/test/ts-faces.test.ts",
  ...(hasRust ? ["vibestack/targets/test/rust-target.test.ts"] : []),
  ...(hasPythonTools ? ["vibestack/targets/test/python-target.test.ts"] : []),
  ...(hasSwift ? ["vibestack/targets/test/swift-kotlin.test.ts"] : []),
  ...(hasRust && hasPythonTools ? ["vibestack/targets/test/differential.test.ts", "vibestack/targets/test/wire-roundtrip.test.ts"] : []),
];

export default project({ root: import.meta.dirname, tests: ["vibestack/testing/test/*.test.ts", "vibestack/emulate/test/*.test.ts", "vibestack/qa/test/*.test.ts", "vibestack/stories/test/*.test.ts", "vibestack/design/test/*.test.ts", "vibestack/remote/test/*.test.ts", ...targetTests] });
