// spec/notes/read.md, "Story: Search private notes and share only what I select"
import type { Driver, Options } from "../../gen/notes__read.conformance.ts";
import type { NoteRead } from "../../gen/notes__read.ts";
import { selectedNotesSession } from "@elizaos/plugin-notes-client";
import { sessionDriver } from "./_notes-harness.ts";

export const driver: Driver<NoteRead> = sessionDriver(selectedNotesSession);
export const options: Options<NoteRead> = { keys: ["read-a", "read-b"] };
