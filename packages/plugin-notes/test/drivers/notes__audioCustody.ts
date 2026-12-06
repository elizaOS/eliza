// spec/notes/audioCustody.md, "Story: Change only the exact reviewed recording and retain its operation receipt"
import type { Driver, Options } from "../../gen/notes__audioCustody.conformance.ts";
import type { AudioCustody } from "../../gen/notes__audioCustody.ts";
import { notesAudioCustodySession } from "@elizaos/plugin-notes-client";
import { sessionDriver } from "./_notes-harness.ts";

export const driver: Driver<AudioCustody> = sessionDriver(notesAudioCustodySession);
export const options: Options<AudioCustody> = { keys: ["audio-a", "audio-b"] };
