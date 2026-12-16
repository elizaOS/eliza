// spec/notes/listFilter.md, "Story: Let the agent narrow my Notes list only after I review it"
import type { Driver, Options } from "../../gen/notes__listFilter.conformance.ts";
import type { ListFilter } from "../../gen/notes__listFilter.ts";
import { notesListFilterSession } from "@elizaos/plugin-notes-client";
import { sessionDriver } from "./_notes-harness.ts";

export const driver: Driver<ListFilter> = sessionDriver(notesListFilterSession);
export const options: Options<ListFilter> = { keys: ["filter-a", "filter-b"] };
