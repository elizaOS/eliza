// spec/pdf/index.md, "Story: Extract a complete document while my request is active"
import type { Driver } from "../../gen/pdf.conformance.ts"
import type { Event, PdfRead } from "../../gen/pdf.ts"
import { PdfReadSession } from "../../src/index.vibe"

const sessions = new Map<string, PdfReadSession>()

function sessionFor(key: string): PdfReadSession {
  const existing = sessions.get(key)
  if (existing !== undefined) return existing
  const created = new PdfReadSession()
  sessions.set(key, created)
  return created
}

export const driver: Driver<PdfRead> = {
  async reset() {
    for (const session of sessions.values()) {
      await session.dispose()
    }
    sessions.clear()
  },
  async dispatch(key: string, event: Event) {
    const session = sessionFor(key)
    try {
      if (event.type === "beginPdfRead") {
        await session.begin({
          kind: event.kind,
          document: event.document,
          first: event.first,
          lastPage: event.lastPage,
          pageCount: event.pageCount,
          authorized: event.authorized,
        })
        return "accepted"
      }
      if (event.type === "recordPdfPage") {
        await session.recordPage({
          document: event.document,
          pageNumber: event.pageNumber,
          visualSucceeded: event.visualSucceeded,
          authorized: event.authorized,
        })
        return "accepted"
      }
      if (event.type === "failPdfRead") {
        await session.fail()
        return "accepted"
      }
      if (event.type === "cancelPdfRead") {
        await session.cancel()
        return "accepted"
      }
      if (event.type === "publishPdfRead") {
        await session.publish(event.authorized)
        return "accepted"
      }
      return "refused"
    } catch {
      return "refused"
    }
  },
  async receive(key: string, raw: unknown) {
    const session = sessionFor(key)
    try {
      await session.receive(raw)
      return "accepted"
    } catch {
      return "refused"
    }
  },
  observe(key: string) {
    return sessionFor(key).state()
  },
}

export const options = { keys: ["doc-a", "doc-b"] }
