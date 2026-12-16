// spec/os/build/androidBuild.md, "Story: Replace published APKs only with this run's verified set"
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/os__build__androidBuild.conformance.ts";
import type { AndroidBuild, Event } from "../../gen/os__build__androidBuild.ts";
import { openAndroidBuild, type AndroidBuildRun } from "../../src/build/android-build.vibe";
import { runDriverStdin, storedMachineDriver } from "./driver-support.ts";

export const driver: Driver & AsyncDisposable = storedMachineDriver<Event, AndroidBuild, AndroidBuildRun>(
  "eliza-os-android-build-",
  "the Android build store",
  (_key, root) => openAndroidBuild({ root, variants: [], pin: "", verify: { command: "true", args: [] } }).pipe(Effect.provide(NodeServices.layer)),
);

export const options: Options = { keys: ["consumer", "other"] };

if (import.meta.main) await runDriverStdin(driver, "consumer");
