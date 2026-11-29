// spec/nativeWebsiteblocker/session.md, "Story: Track an active website block session from install through removal or expiry"
import type { Driver } from "../../gen/nativeWebsiteblocker__session.conformance.ts"
import { WebsiteBlockerWeb } from "../../src/index.vibe"

interface DriverEntry {
  readonly client: WebsiteBlockerWeb
  nowMs: number
}

function makeDriverFetcher(getClient: () => WebsiteBlockerWeb): (url: string, init?: RequestInit) => Promise<Response> {
  return (url, init) => {
    const method = init?.method ?? "GET"
    if (url.endsWith("/api/website-blocker") && method === "PUT") {
      const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { websites?: string[]; durationMinutes?: number | null }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            success: true,
            endsAt: null,
            request: { websites: parsed.websites ?? [], durationMinutes: parsed.durationMinutes ?? null },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
    }
    if (url.endsWith("/api/website-blocker") && method === "DELETE") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            success: true,
            removed: true,
            status: { active: false, endsAt: null, websites: [], canUnblockEarly: true, requiresElevation: false },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
    }
    const active = getClient().getSessionState().active
    return Promise.resolve(
      new Response(
        JSON.stringify({
          status: active ? "active" : "inactive",
          available: true,
          active,
          hostsFilePath: "/etc/hosts",
          endsAt: null,
          websites: [],
          requestedWebsites: [],
          blockedWebsites: [],
          allowedWebsites: [],
          matchMode: "subdomain",
          canUnblockEarly: true,
          requiresElevation: false,
          engine: "hosts-file",
          platform: "darwin",
          supportsElevationPrompt: false,
          elevationPromptMethod: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    )
  }
}

let entries = new Map<string, DriverEntry>()

function entryFor(key: string): DriverEntry {
  let entry = entries.get(key)
  if (!entry) {
    const state = { nowMs: 0 }
    let clientRef: WebsiteBlockerWeb | null = null
    const client = new WebsiteBlockerWeb({
      apiBase: "http://driver.local",
      now: () => state.nowMs,
      fetcher: makeDriverFetcher(() => clientRef!),
    })
    clientRef = client
    entry = Object.assign(state, { client })
    entries.set(key, entry)
  }
  return entry
}

export const driver: Driver = {
  reset() {
    entries = new Map()
  },
  async dispatch(key, event) {
    const entry = entryFor(key)
    const before = entry.client.getSessionState()
    switch (event.type) {
      case "startWebsiteSession": {
        if (before.active || !event.granted || event.domainCount <= 0 || event.nowMs < 0) return "refused"
        if (event.deadlineMs !== 0 && event.deadlineMs <= event.nowMs) return "refused"
        entry.nowMs = event.nowMs
        const websites = Array.from({ length: event.domainCount }, (_, idx) => `site${idx + 1}.example.com`)
        const res = await entry.client.startBlock({
          websites,
          durationMinutes: null,
          granted: event.granted,
          deadlineMs: event.deadlineMs,
        })
        return res.success && entry.client.getSessionState().active ? "accepted" : "refused"
      }
      case "stopWebsiteSession": {
        if (!before.active) return "refused"
        const res = await entry.client.stopBlock()
        return res.success && !entry.client.getSessionState().active ? "accepted" : "refused"
      }
      case "expireWebsiteSession": {
        if (!before.active || before.deadlineMs <= 0 || event.nowMs < before.deadlineMs) return "refused"
        entry.nowMs = event.nowMs
        await entry.client.getStatus()
        return !entry.client.getSessionState().active ? "accepted" : "refused"
      }
    }
  },
  observe(key) {
    return entryFor(key).client.getSessionState()
  },
}
