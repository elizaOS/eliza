// spec/os/android/taskKeys.md, "Story: Keep each account's tasks under its own key"; spec/os/android/taskKeys.md, "Each account has at most one task key, and a stored key is never replaced"; spec/os/android/taskKeys.md, "The current account's key is released only as the storage key of a launch newer than every earlier one"; spec/os/android/taskKeys.md, "An account change, a sign-out or a reset retires the release"
import type { Driver, Options } from "../../gen/os__android__taskKeys.conformance.ts";
import { answerDriverLines, jvmDriver } from "./jvm-adapter.ts";

const KEY = "custody";

export const driver: Driver & AsyncDisposable = jvmDriver("ai.eliza.plugins.securestore.nativeonly.TaskKeyCustodyReplay");
export const options: Options = { keys: [KEY] };

if (import.meta.main) await answerDriverLines(driver, KEY, (key) => driver.observeOutput?.(key));
