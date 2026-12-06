// spec/notes/client.md, "Story: Read and save a note under the current connection"
import type { Driver, Options } from "../../gen/notes__client.conformance.ts";
import type { NoteView } from "../../gen/notes__client.ts";
import { notesViewSession } from "@elizaos/plugin-notes-client";
import { sessionDriver } from "./_notes-harness.ts";

export const driver: Driver<NoteView> = sessionDriver(notesViewSession);
export const options: Options<NoteView> = { keys: ["client-a", "client-b"] };
