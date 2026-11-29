// spec/github/deviceFlow.md, "Story: Sign in to GitHub from the account setup screen"
import type { Driver } from "../../gen/github__deviceFlow.conformance.ts"
import type { Event, GithubDeviceCaller, GithubDeviceFlow, GithubDeviceObservation } from "../../gen/github__deviceFlow.ts"
import {
  canAcceptDeviceFlowObservation,
  clearDeviceFlowLastEffects,
  clearDeviceFlowsForTest,
  expireDeviceFlow,
  GitHubService,
  parseDeviceFlowEvent,
  parseDeviceFlowSender,
  pollDeviceFlow,
  startDeviceFlow,
} from "../../src/index.vibe"

interface InFlightPoll {
  readonly resolveFetch: (response: Response) => void
  readonly rejectFetch: (err: Error) => void
  readonly settled: Promise<void>
}

let service = new GitHubService()
const inFlightPolls = new Map<string, InFlightPoll>()

function responseForObservation(observation: GithubDeviceObservation): Response {
  let body: Record<string, unknown>
  switch (observation) {
    case "GitHubDeviceTokenStored":
      body = { access_token: "gho_conformance_token", scope: "repo" }
      break
    case "GitHubDeviceStillPending":
      body = { error: "authorization_pending" }
      break
    case "GitHubDeviceSlowDown":
      body = { error: "slow_down" }
      break
    case "GitHubDeviceAccessDenied":
      body = { error: "access_denied" }
      break
    case "GitHubDeviceCodeExpired":
      body = { error: "expired_token" }
      break
    default:
      body = { error: "bad_verification_code" }
      break
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
}

async function settleInFlight(key: string): Promise<void> {
  const pending = inFlightPolls.get(key)
  if (pending === undefined) return
  inFlightPolls.delete(key)
  pending.rejectFetch(new Error("flow cancelled or reset"))
  await pending.settled
}

async function runEvent(key: string, event: Event, sender: GithubDeviceCaller): Promise<"accepted" | "refused"> {
  switch (event.type) {
    case "startGitHubDevice": {
      const expiresIn = Math.floor((event.deadline - event.nowMs) / 1_000)
      const fetchImpl: typeof fetch = () =>
        Promise.resolve(new Response(JSON.stringify({
          device_code: `dc-${key}`,
          user_code: "ABCD-1234",
          verification_uri: "https://github.com/login/device",
          interval: event.intervalSeconds,
          expires_in: expiresIn,
        }), { status: 200, headers: { "content-type": "application/json" } }))
      try {
        await startDeviceFlow({
          clientId: "cid-conformance",
          agentKey: event.binding.agentKey,
          deps: {
            fetchImpl,
            now: () => event.nowMs,
            flowId: event.binding.flowId,
            by: sender,
            store: service.deviceFlows,
            slotKey: key,
          },
        })
        return "accepted"
      } catch {
        return "refused"
      }
    }
    case "pollGitHubDevice": {
      let resolveFetch!: (res: Response) => void
      let rejectFetch!: (err: Error) => void
      let markFetchStarted!: () => void
      const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve })
      const fetchDeferred = new Promise<Response>((resolve, reject) => {
        resolveFetch = resolve
        rejectFetch = reject
      })
      const fetchImpl: typeof fetch = () => {
        markFetchStarted()
        return fetchDeferred
      }
      const pollPromise = pollDeviceFlow({
        flowId: event.binding.flowId,
        agentKey: event.binding.agentKey,
        deps: {
          fetchImpl,
          now: () => event.nowMs,
          by: sender,
          autoExpire: false,
          store: service.deviceFlows,
          slotKey: key,
        },
      })
      const race = await Promise.race([
        fetchStarted.then(() => "started" as const),
        pollPromise.then(() => "refused" as const, () => "refused" as const),
      ])
      if (race !== "started") return "refused"
      inFlightPolls.set(key, {
        resolveFetch,
        rejectFetch,
        settled: pollPromise.then(() => undefined, () => undefined),
      })
      return "accepted"
    }
    case "expireGitHubDevice": {
      const outcome = expireDeviceFlow(key, event.nowMs, { by: sender, store: service.deviceFlows })
      if (outcome === "accepted") {
        await settleInFlight(key)
      }
      return outcome
    }
    case "observeGitHubDevice": {
      if (!canAcceptDeviceFlowObservation(key, event.binding, event.pollAt, event.observation, sender, service.deviceFlows)) {
        clearDeviceFlowLastEffects(key, service.deviceFlows)
        return "refused"
      }
      const pending = inFlightPolls.get(key)
      if (pending === undefined) {
        clearDeviceFlowLastEffects(key, service.deviceFlows)
        return "refused"
      }
      inFlightPolls.delete(key)
      if (event.observation === "GitHubDeviceTransportFailure") {
        pending.rejectFetch(new Error("transport failure"))
      } else {
        pending.resolveFetch(responseForObservation(event.observation))
      }
      await pending.settled
      return "accepted"
    }
  }
}

export const driver: Driver<GithubDeviceFlow> = {
  async reset() {
    const keys = Array.from(inFlightPolls.keys())
    for (const key of keys) {
      await settleInFlight(key)
    }
    clearDeviceFlowsForTest()
    await service.stop()
    service = new GitHubService()
  },
  dispatch(key: string, event: Event, by?: unknown) {
    return runEvent(key, event, by as GithubDeviceCaller)
  },
  observe(key: string): GithubDeviceFlow {
    return service.deviceFlows.getState(key)
  },
  observeOutput(key: string) {
    return service.deviceFlows.getLastEffects(key)
  },
  async receive(key: string, raw: unknown, by?: unknown) {
    const parsedEvent = parseDeviceFlowEvent(raw)
    const parsedSender = parseDeviceFlowSender(by)
    if (parsedEvent === undefined || parsedSender === undefined) {
      clearDeviceFlowLastEffects(key, service.deviceFlows)
      return "refused"
    }
    return runEvent(key, parsedEvent, parsedSender)
  },
}

export const options = { keys: ["a", "b"] }
