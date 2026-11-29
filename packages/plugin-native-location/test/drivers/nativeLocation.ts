// spec/nativeLocation/index.md, "A watch reports under the identifier it acquired until that watch is cleared"
import type { Driver } from "../../gen/nativeLocation.conformance.ts"
import type { Event, LocationWatch } from "../../gen/nativeLocation.ts"
import { LocationWeb } from "../../src/index.vibe"

function createDriverGeo(): Geolocation {
  let seq = 0
  return {
    getCurrentPosition: () => {},
    watchPosition: () => {
      seq += 1
      return seq
    },
    clearWatch: () => {},
  }
}

const instances = new Map<string, LocationWeb>()

function forKey(key: string): LocationWeb {
  const existing = instances.get(key)
  if (existing) return existing
  const created = new LocationWeb(createDriverGeo())
  instances.set(key, created)
  return created
}

export const driver: Driver<LocationWatch> = {
  reset() {
    instances.clear()
  },
  async dispatch(key: string, event: Event) {
    const web = forKey(key)
    switch (event.type) {
      case "registerWatch":
        try {
          await web.watchPosition({ watchId: event.watchId, grant: event.grant })
          return "accepted"
        } catch {
          return "refused"
        }
      case "clearWatch":
        return (await web.clearActiveWatch(event.watchId)) ? "accepted" : "refused"
    }
  },
  observe(key: string): LocationWatch {
    return forKey(key).getWatchSpecState()
  },
  receive(key: string, raw: unknown) {
    return forKey(key).receiveWatchEvent(raw)
  },
}

export const options = { keys: ["a", "b"] }
