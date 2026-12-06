// spec/files/screen/recent.md, "Story: Find what I opened lately"; spec/files/screen/recent.md, "Story: Pick a file with the system picker"
import type { Driver, Options } from "../../gen/files__screen__recent.conformance.ts";
import type { Recent } from "../../gen/files__screen__recent.ts";
import { FilesRecent } from "../../src/screen/machines.vibe";
import { createStoredSenderScreenDriver, defaultKeys, ownerOrPhone } from "./_files-harness.ts";

export const driver: Driver<Recent> = createStoredSenderScreenDriver("files/recent", FilesRecent, ownerOrPhone);
export const options: Options<Recent> = { keys: [...defaultKeys] };
