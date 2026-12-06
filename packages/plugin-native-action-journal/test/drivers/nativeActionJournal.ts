// spec/nativeActionJournal/index.md, "Story: Resume an approved operation after the device restarts"; spec/nativeActionJournal/index.md, "A reservation binds the owner scope, proposal, operation and record digest"; spec/nativeActionJournal/index.md, "Only a reservation starts applying and a terminal receipt cannot change"
import { ManagedRuntime } from "effect"
import type { ActionJournalClient, ActionJournalEntry } from "@elizaos/os-bridges"
import type { Driver, Options } from "../../gen/nativeActionJournal.conformance.ts"
import type { Entry, Event } from "../../gen/nativeActionJournal.ts"
import {
  currentJournalEntry,
  finishJournalEntry,
  markJournalEntryApplying,
  nativeActionJournalMachine,
  receiveJournalEvent,
  reserveJournalEntry,
} from "../../src/index.vibe"

function makeFakeClient(): ActionJournalClient {
  const rows = new Map<string, ActionJournalEntry>()
  const keyOf = (scope: string, proposalId: string) => `${scope}\0${proposalId}`
  return {
    reserve(input) {
      const k = keyOf(input.scope, input.proposalId)
      const existing = rows.get(k)
      if (existing !== undefined) return Promise.resolve({ created: false, entry: existing })
      const entry: ActionJournalEntry = {
        phase: "reserved",
        scope: input.scope,
        proposalId: input.proposalId,
        operationId: input.operationId,
        operationHash: input.operationHash,
        record: input.record,
        createdAt: 1,
      }
      rows.set(k, entry)
      return Promise.resolve({ created: true, entry })
    },
    markApplying(input) {
      const k = keyOf(input.scope, input.proposalId)
      const existing = rows.get(k)
      const base = existing ?? {
        scope: input.scope,
        proposalId: input.proposalId,
        operationId: "op",
        operationHash: "hash",
        record: {},
        createdAt: 1,
      }
      const next: ActionJournalEntry = {
        phase: "applying",
        scope: base.scope,
        proposalId: base.proposalId,
        operationId: base.operationId,
        operationHash: base.operationHash,
        record: base.record,
        createdAt: base.createdAt,
        attemptId: input.attemptId,
      }
      rows.set(k, next)
      return Promise.resolve(next)
    },
    finish(input) {
      const k = keyOf(input.scope, input.proposalId)
      const existing = rows.get(k)
      const base = existing ?? {
        scope: input.scope,
        proposalId: input.proposalId,
        operationId: "op",
        operationHash: "hash",
        record: {},
        createdAt: 1,
      }
      const next: ActionJournalEntry = {
        phase: "terminal",
        scope: base.scope,
        proposalId: base.proposalId,
        operationId: base.operationId,
        operationHash: base.operationHash,
        record: base.record,
        createdAt: base.createdAt,
        status: input.status,
        summary: input.summary,
        ...(input.result === undefined ? {} : { result: input.result }),
      }
      rows.set(k, next)
      return Promise.resolve(next)
    },
    get(input) {
      return Promise.resolve(rows.get(keyOf(input.scope, input.proposalId)) ?? null)
    },
    list(scope) {
      return Promise.resolve([...rows.values()].filter((row) => row.scope === scope))
    },
  }
}

function makeRuntime() {
  return ManagedRuntime.make(nativeActionJournalMachine())
}

const slots = new Map<string, { readonly runtime: ReturnType<typeof makeRuntime>; readonly client: ActionJournalClient }>()

function slotOf(key: string) {
  const existing = slots.get(key)
  if (existing !== undefined) return existing
  const created = { runtime: makeRuntime(), client: makeFakeClient() }
  slots.set(key, created)
  return created
}

async function dispatchEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const { runtime, client } = slotOf(key)
  try {
    switch (event.type) {
      case "reserve":
        await runtime.runPromise(reserveJournalEntry(event.held, client))
        return "accepted"
      case "markApplying":
        await runtime.runPromise(markJournalEntryApplying(event.attemptId, client))
        return "accepted"
      case "finish":
        await runtime.runPromise(finishJournalEntry(event.receipt, client))
        return "accepted"
      default: {
        const unreachable: never = event
        return unreachable
      }
    }
  } catch {
    return "refused"
  }
}

export const driver: Driver<Entry> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const slot of slots.values()) await slot.runtime.dispose()
    slots.clear()
  },
  dispatch: (key, event) => dispatchEvent(key, event),
  async receive(key, raw) {
    const { runtime } = slotOf(key)
    try {
      await runtime.runPromise(receiveJournalEvent(raw))
      return "accepted"
    } catch {
      return "refused"
    }
  },
  async observe(key) {
    const { runtime } = slotOf(key)
    return await runtime.runPromise(currentJournalEntry())
  },
  async [Symbol.asyncDispose]() {
    for (const slot of slots.values()) await slot.runtime.dispose()
    slots.clear()
  },
}

export const options: Options<Entry> = { keys: ["a", "b"] }
