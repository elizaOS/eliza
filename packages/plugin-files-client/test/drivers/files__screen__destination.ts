// spec/files/screen/destination.md, "Story: Choose a destination"
import type { Driver, Options } from "../../gen/files__screen__destination.conformance.ts";
import type { Sheet } from "../../gen/files__screen__destination.ts";
import { FilesDestination } from "../../src/screen/machines.vibe";
import { createStoredScreenDriver, defaultKeys } from "./_files-harness.ts";

export const driver: Driver<Sheet> = createStoredScreenDriver("files/destination", FilesDestination);
export const options: Options<Sheet> = { keys: [...defaultKeys] };
