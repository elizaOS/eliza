// spec/files/screen/trash.md, "Story: Delete into the Trash"; spec/files/screen/trash.md, "Story: See what is in the Trash"; spec/files/screen/trash.md, "Story: Bring something back"; spec/files/screen/trash.md, "Story: Erase for good"; spec/files/screen/trash.md, "Story: Come back to the Trash after a restart"
import type { Driver, Options } from "../../gen/files__screen__trash.conformance.ts";
import type { Trash } from "../../gen/files__screen__trash.ts";
import { FilesTrash } from "../../src/screen/machines.vibe";
import { createStoredSenderScreenDriver, defaultKeys, ownerOrPhone } from "./_files-harness.ts";

export const driver: Driver<Trash> = createStoredSenderScreenDriver("files/trash", FilesTrash, ownerOrPhone);
export const options: Options<Trash> = { keys: [...defaultKeys] };
