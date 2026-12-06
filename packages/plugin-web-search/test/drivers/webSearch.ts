// spec/webSearch/index.md, "Story: Search the web through my selected profile"
import type { Driver } from "../../gen/webSearch.conformance.ts"
import type { Event, Search } from "../../gen/webSearch.ts"
import { WebSearchSession } from "../../src/index.vibe"

const sessions = new Map<string, WebSearchSession>()

function sessionFor(key: string): WebSearchSession {
  const existing = sessions.get(key)
  if (existing !== undefined) return existing
  const created = new WebSearchSession()
  sessions.set(key, created)
  return created
}

export const driver: Driver<Search> = {
  async reset() {
    for (const session of sessions.values()) {
      await session.dispose()
    }
    sessions.clear()
  },
  async dispatch(key: string, event: Event) {
    const session = sessionFor(key)
    try {
      if (event.type === "dispatchSearch") {
        await session.dispatch({
          query: event.query,
          queryUnits: event.queryUnits,
          selection: event.selection,
          supportsFilters: event.supportsFilters,
          targetReady: event.targetReady,
        })
        return "accepted"
      }
      if (event.type === "openSearchTab") {
        await session.openTab({
          targetId: event.targetId,
          profileId: event.profileId,
          tabId: event.tabId,
        })
        return "accepted"
      }
      if (event.type === "readSearchTab") {
        await session.readTab({
          targetId: event.targetId,
          profileId: event.profileId,
          tabId: event.tabId,
          complete: event.complete,
          resultCount: event.resultCount,
        })
        return "accepted"
      }
      if (event.type === "readKeylessSearch") {
        await session.readKeyless(event.resultCount)
        return "accepted"
      }
      if (event.type === "failSearch") {
        await session.fail()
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

export const options = { keys: ["search-a", "search-b"] }
