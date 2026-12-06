// spec/nativeActionJournal/index.md, "Story: Resume an approved operation after the device restarts"; spec/nativeActionJournal/index.md, "A reservation binds the owner scope, proposal, operation and record digest"; spec/nativeActionJournal/index.md, "Only a reservation starts applying and a terminal receipt cannot change"
import { Exit, ManagedRuntime } from "effect"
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
  const baseFor = (scope: string, proposalId: string) => {
    const existing = rows.get(keyOf(scope, proposalId))
    return existing ?? { scope, proposalId, operationId: "op", operationHash: "hash", record: {}, createdAt: 1 }
  }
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
      const base = baseFor(input.scope, input.proposalId)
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
      rows.set(keyOf(input.scope, input.proposalId), next)
      return Promise.resolve(next)
    },
    finish(input) {
      const base = baseFor(input.scope, input.proposalId)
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
      rows.set(keyOf(input.scope, input.proposalId), next)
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

const journals = new Map<string, { readonly runtime: ReturnType<typeof createJournalRuntime>; readonly client: ActionJournalClient }>()

function createJournalRuntime() {
  return ManagedRuntime.make(nativeActionJournalMachine())
}

function journalFor(key: string) {
  const hit = journals.get(key)
  if (hit !== undefined) return hit
  const fresh = { runtime: createJournalRuntime(), client: makeFakeClient() }
  journals.set(key, fresh)
  return fresh
}

async function disposeJournals() {
  await Promise.all([...journals.values()].map((item) => item.runtime.dispose()))
  journals.clear()
}

async function runJournalEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const { runtime, client } = journalFor(key)
  if (event.type === "reserve") {
    return Exit.isSuccess(await runtime.runPromiseExit(reserveJournalEntry(event.held, client))) ? "accepted" : "refused"
  }
  if (event.type === "markApplying") {
    return Exit.isSuccess(await runtime.runPromiseExit(markJournalEntryApplying(event.attemptId, client))) ? "accepted" : "refused"
  }
  return Exit.isSuccess(await runtime.runPromiseExit(finishJournalEntry(event.receipt, client))) ? "accepted" : "refused"
}

export const driver: Driver<Entry> & { [Symbol.asyncDispose](): Promise<void> } = {
  reset: disposeJournals,
  dispatch: runJournalEvent,
  async receive(key, raw) {
    const outcome = await journalFor(key).runtime.runPromiseExit(receiveJournalEvent(raw))
    return Exit.isSuccess(outcome) ? "accepted" : "refused"
  },
  observe: (key) => journalFor(key).runtime.runPromise(currentJournalEntry()),
  [Symbol.asyncDispose]: disposeJournals,
}

export const options: Options<Entry> = { keys: ["a", "b"] }
