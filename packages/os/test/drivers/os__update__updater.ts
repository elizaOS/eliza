// spec/os/update/updater.md, "Story: Install a verified update once"
import type { Driver, Options } from "../../gen/os__update__updater.conformance.ts";
import type { SystemUpdate } from "../../gen/os__update__updater.ts";
import { jvmDriver } from "./jvm-adapter.ts";

export const driver: Driver<SystemUpdate> & AsyncDisposable = jvmDriver("ai.eliza.systemupdater.JournalReplay");

export const options: Options<SystemUpdate> = {
  keys: ["device"],
};
