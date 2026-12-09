// spec/files/screen/search.md, "Story: Filter what I see"
import type { Driver, Options } from "../../gen/files__screen__search.conformance.ts";
import type { Search } from "../../gen/files__screen__search.ts";
import { FilesSearch } from "../../src/screen/machines.vibe";
import { createStoredScreenDriver, defaultKeys } from "./_files-harness.ts";

export const driver: Driver<Search> = createStoredScreenDriver("files/search", FilesSearch);
export const options: Options<Search> = { keys: [...defaultKeys] };
