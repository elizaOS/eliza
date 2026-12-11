// spec/files/screen/preview.md, "Story: Look at a file"; spec/files/screen/preview.md, "Story: Act on the file I am looking at"; spec/files/screen/preview.md, "Story: Get a file back when access was lost"; spec/files/screen/preview.md, "Story: Come back to a preview after a restart"
import type { Driver, Options } from "../../gen/files__screen__preview.conformance.ts";
import type { Preview } from "../../gen/files__screen__preview.ts";
import { FilesPreview } from "../../src/screen/machines.vibe";
import { createStoredSenderScreenDriver, defaultKeys, ownerOrPhone } from "./_files-harness.ts";

export const driver: Driver<Preview> = createStoredSenderScreenDriver("files/preview", FilesPreview, ownerOrPhone);
export const options: Options<Preview> = { keys: [...defaultKeys] };
