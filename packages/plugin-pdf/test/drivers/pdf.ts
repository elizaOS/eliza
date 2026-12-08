// spec/pdf/index.md, "Story: Extract a complete document while my request is active"
import type { Driver } from "../../gen/pdf.conformance.ts"
import type { Event, PdfRead } from "../../gen/pdf.ts"
import { PdfReadSession } from "../../src/index.vibe"

const pdfSessions = new Map<string, PdfReadSession>()

const getPdfSession = (docKey: string): PdfReadSession => {
  let session = pdfSessions.get(docKey)
  if (!session) {
    session = new PdfReadSession()
    pdfSessions.set(docKey, session)
  }
  return session
}

async function applyPdfEvent(session: PdfReadSession, ev: Event): Promise<boolean> {
  switch (ev.type) {
    case "beginPdfRead":
      await session.begin({ kind: ev.kind, document: ev.document, first: ev.first, lastPage: ev.lastPage, pageCount: ev.pageCount, authorized: ev.authorized })
      return true
    case "recordPdfPage":
      await session.recordPage({ document: ev.document, pageNumber: ev.pageNumber, visualSucceeded: ev.visualSucceeded, authorized: ev.authorized })
      return true
    case "failPdfRead":
      await session.fail()
      return true
    case "cancelPdfRead":
      await session.cancel()
      return true
    case "publishPdfRead":
      await session.publish(ev.authorized)
      return true
    default:
      return false
  }
}

export const options = { keys: ["doc-a", "doc-b"] }

export const driver: Driver<PdfRead> = {
  observe: (docKey) => getPdfSession(docKey).state(),
  reset: async () => {
    await Promise.all([...pdfSessions.values()].map((s) => s.dispose()))
    pdfSessions.clear()
  },
  dispatch: (docKey, ev) => applyPdfEvent(getPdfSession(docKey), ev).then((ok) => (ok ? "accepted" : "refused"), () => "refused"),
  receive: (docKey, raw) => getPdfSession(docKey).receive(raw).then(() => "accepted", () => "refused"),
}
