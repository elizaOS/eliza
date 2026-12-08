// spec/webSearch/index.md, "Story: Search the web through my selected profile"
import type { Driver } from "../../gen/webSearch.conformance.ts"
import type { Event, Search } from "../../gen/webSearch.ts"
import { WebSearchSession } from "../../src/index.vibe"

const activeSearches = new Map<string, WebSearchSession>()

function openSearch(searchKey: string): WebSearchSession {
  const existing = activeSearches.get(searchKey)
  if (existing !== undefined) return existing
  const created = new WebSearchSession()
  activeSearches.set(searchKey, created)
  return created
}

async function runSearchStep(target: WebSearchSession, step: Event): Promise<"accepted" | "refused"> {
  if (step.type === "dispatchSearch") {
    await target.dispatch({ query: step.query, queryUnits: step.queryUnits, selection: step.selection, supportsFilters: step.supportsFilters, targetReady: step.targetReady })
    return "accepted"
  }
  if (step.type === "openSearchTab") {
    await target.openTab({ targetId: step.targetId, profileId: step.profileId, tabId: step.tabId })
    return "accepted"
  }
  if (step.type === "readSearchTab") {
    await target.readTab({ targetId: step.targetId, profileId: step.profileId, tabId: step.tabId, complete: step.complete, resultCount: step.resultCount })
    return "accepted"
  }
  if (step.type === "readKeylessSearch") {
    await target.readKeyless(step.resultCount)
    return "accepted"
  }
  if (step.type === "failSearch") {
    await target.fail()
    return "accepted"
  }
  return "refused"
}

export const driver: Driver<Search> = {
  async reset() {
    const entries = [...activeSearches.values()]
    activeSearches.clear()
    for (const item of entries) await item.dispose()
  },
  async dispatch(searchKey: string, step: Event) {
    try {
      return await runSearchStep(openSearch(searchKey), step)
    } catch {
      return "refused"
    }
  },
  async receive(searchKey: string, raw: unknown) {
    try {
      await openSearch(searchKey).receive(raw)
      return "accepted"
    } catch {
      return "refused"
    }
  },
  observe: (searchKey: string) => openSearch(searchKey).state(),
}

export const options = { keys: ["search-a", "search-b"] }
