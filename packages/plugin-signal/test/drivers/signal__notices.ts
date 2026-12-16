// spec/signal/notices.md, "Story: Hear about new Signal messages without noise"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/signal__notices.conformance.ts"
import type { Event, Notices } from "../../gen/signal__notices.ts"
import { openSignalNotices, type SignalNotices } from "../../src/account/service.vibe"

const trackers = new Map<string, SignalNotices>()

function trackerOf(key: string): SignalNotices {
  const existing = trackers.get(key)
  if (existing !== undefined) return existing
  const created = Effect.runSync(openSignalNotices({
    available: () => true,
    post: () => Promise.resolve(),
    withdraw: () => Promise.resolve(),
  }))
  trackers.set(key, created)
  return created
}

export const driver: Driver<Notices> = {
  reset() {
    trackers.clear()
  },
  async dispatch(key: string, event: Event) {
    const tracker = trackerOf(key)
    switch (event.type) {
      case "syncChanged":
        return (await Effect.runPromise(tracker.syncChanged(event.syncing, event.notifyAllowed))) ? "accepted" : "refused"
      case "chatSettingsChanged":
        return (await Effect.runPromise(tracker.chatSettingsChanged(event.chat, event.isMuted, event.isArchived, event.isBlocked))) ? "accepted" : "refused"
      case "caughtUp":
        return (await Effect.runPromise(tracker.caughtUp(event.point))) ? "accepted" : "refused"
      case "arrived":
        return (await Effect.runPromise(tracker.arrived(event.point, event.incoming, event.now, "Signal", "Message"))) ? "accepted" : "refused"
      case "frontChatChanged":
        return (await Effect.runPromise(tracker.frontChatChanged(event.chat, event.now))) ? "accepted" : "refused"
      case "chatRead":
        return (await Effect.runPromise(tracker.chatRead(event.chat))) ? "accepted" : "refused"
    }
  },
  observe(key: string) {
    return Effect.runSync(trackerOf(key).state())
  },
}

export const options: Options<Notices> = {
  keys: ["signal-notices-a", "signal-notices-b"],
}
