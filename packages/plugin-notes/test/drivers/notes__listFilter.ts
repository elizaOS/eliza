// spec/notes/listFilter.md, "Story: Let the agent narrow my Notes list only after I review it"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/notes__listFilter.conformance.ts"
import type { ListFilter } from "../../gen/notes__listFilter.ts"
import { notesListFilterSession, type NotesListFilterSession } from "@elizaos/plugin-notes-client"

const sessions = new Map<string, NotesListFilterSession>()

const sessionFor = (key: string): NotesListFilterSession => {
  const found = sessions.get(key)
  if (found !== undefined) return found
  const made = Effect.runSync(notesListFilterSession())
  sessions.set(key, made)
  return made
}

export const driver: Driver<ListFilter> = {
  reset() {
    sessions.clear()
  },
  dispatch: (key, event) => Effect.runSync(sessionFor(key).step(event)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(sessionFor(key).state()),
}

export const options: Options<ListFilter> = { keys: ["filter-a", "filter-b"] }
