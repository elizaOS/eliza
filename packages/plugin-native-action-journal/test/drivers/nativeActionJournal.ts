// spec/nativeActionJournal/index.md, "A reservation binds the owner scope, proposal, operation and record digest"
import type { Driver } from "../../gen/nativeActionJournal.conformance.ts"
import type { Entry, Event } from "../../gen/nativeActionJournal.ts"
import { ManagedActionJournal } from "../../src/index.vibe"

const journals = new Map<string, ManagedActionJournal>()

function forKey(key: string): ManagedActionJournal {
  const existing = journals.get(key)
  if (existing) return existing
  const created = new ManagedActionJournal()
  journals.set(key, created)
  return created
}

export const driver: Driver<Entry> = {
  reset() {
    journals.clear()
  },
  dispatch(key: string, event: Event) {
    const journal = forKey(key)
    switch (event.type) {
      case "reserve":
        return journal.reserve(event.held)
      case "markApplying":
        return journal.markApplying(event.attemptId)
      case "finish":
        return journal.finish(event.receipt)
    }
  },
  observe(key: string): Entry {
    return forKey(key).state()
  },
  receive(key: string, raw: unknown) {
    return forKey(key).receive(raw)
  },
}

export const options = { keys: ["a", "b"] }
