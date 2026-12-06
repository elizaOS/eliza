// spec/notes/audioCustody.md, "Story: Change only the exact reviewed recording and retain its operation receipt"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/notes__audioCustody.conformance.ts"
import type { AudioCustody } from "../../gen/notes__audioCustody.ts"
import { notesAudioCustodySession, type AudioCustodySession } from "@elizaos/plugin-notes-client"

const sessions = new Map<string, AudioCustodySession>()

const sessionFor = (key: string): AudioCustodySession => {
  const found = sessions.get(key)
  if (found !== undefined) return found
  const made = Effect.runSync(notesAudioCustodySession())
  sessions.set(key, made)
  return made
}

export const driver: Driver<AudioCustody> = {
  reset() {
    sessions.clear()
  },
  dispatch: (key, event) => Effect.runSync(sessionFor(key).step(event)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(sessionFor(key).state()),
}

export const options: Options<AudioCustody> = { keys: ["audio-a", "audio-b"] }
