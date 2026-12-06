// spec/files/screen/change.md, "Story: Change my files"; spec/files/screen/change.md, "Story: Share what I selected"; spec/files/screen/change.md, "Story: Come back to my changes after a restart"
import type { Driver, Options } from "../../gen/files__screen__change.conformance.ts";
import type { Change } from "../../gen/files__screen__change.ts";
import { FilesChange } from "../../src/screen/machines.vibe";
import { createStoredScreenDriver, defaultKeys } from "./_files-harness.ts";

export const driver: Driver<Change> = createStoredScreenDriver("files/change", FilesChange);
export const options: Options<Change> = { keys: [...defaultKeys] };
