// spec/notes/read.md, "Story: Search private notes and share only what I select"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/notes__read.conformance.ts"
import type { NoteRead } from "../../gen/notes__read.ts"
import { selectedNotesSession, type NotesReadSession } from "@elizaos/plugin-notes-client"

const sessions = new Map<string, NotesReadSession>()

const sessionFor = (key: string): NotesReadSession => {
  const found = sessions.get(key)
  if (found !== undefined) return found
  const made = Effect.runSync(selectedNotesSession())
  sessions.set(key, made)
  return made
}

export const driver: Driver<NoteRead> = {
  reset() {
    sessions.clear()
  },
  dispatch: (key, event) => Effect.runSync(sessionFor(key).step(event)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(sessionFor(key).state()),
}

export const options: Options<NoteRead> = { keys: ["read-a", "read-b"] }
