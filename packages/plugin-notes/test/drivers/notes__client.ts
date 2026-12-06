// spec/notes/client.md, "Story: Read and save a note under the current connection"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/notes__client.conformance.ts"
import type { NoteView } from "../../gen/notes__client.ts"
import { notesViewSession, type NotesViewSession } from "@elizaos/plugin-notes-client"

const sessions = new Map<string, NotesViewSession>()

const sessionFor = (key: string): NotesViewSession => {
  const found = sessions.get(key)
  if (found !== undefined) return found
  const made = Effect.runSync(notesViewSession())
  sessions.set(key, made)
  return made
}

export const driver: Driver<NoteView> = {
  reset() {
    sessions.clear()
  },
  dispatch: (key, event) => Effect.runSync(sessionFor(key).step(event)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(sessionFor(key).state()),
}

export const options: Options<NoteView> = { keys: ["client-a", "client-b"] }
