// spec/nativePhotoGraph/index.md, "Story: Index device screenshots once with incremental deduplication"; spec/nativePhotoGraph/index.md, "Story: Monitor saved places within Apple CoreLocation geofence limits"
import { ManagedRuntime } from "effect"
import type { Driver, Options } from "../../gen/nativePhotoGraph.conformance.ts"
import type { Event, PhotoGraphIndex } from "../../gen/nativePhotoGraph.ts"
import {
  armPhotoGraphRegion,
  currentPhotoGraphIndex,
  disarmPhotoGraphRegion,
  indexPhotoGraphAsset,
  photoGraphMachine,
  receivePhotoGraphEvent,
} from "../../src/index.vibe"

function makeRuntime() {
  return ManagedRuntime.make(photoGraphMachine())
}

const graphs = new Map<string, ReturnType<typeof makeRuntime>>()

function graphOf(key: string) {
  const existing = graphs.get(key)
  if (existing !== undefined) return existing
  const created = makeRuntime()
  graphs.set(key, created)
  return created
}

async function dispatchEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const runtime = graphOf(key)
  try {
    switch (event.type) {
      case "indexAsset":
        await runtime.runPromise(indexPhotoGraphAsset(event.access, event.assetId))
        return "accepted"
      case "armGeofence":
        await runtime.runPromise(armPhotoGraphRegion(event.regionId))
        return "accepted"
      case "disarmGeofence":
        await runtime.runPromise(disarmPhotoGraphRegion(event.regionId))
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

export const driver: Driver<PhotoGraphIndex> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const runtime of graphs.values()) await runtime.dispose()
    graphs.clear()
  },
  dispatch: (key, event) => dispatchEvent(key, event),
  async receive(key, raw) {
    const runtime = graphOf(key)
    try {
      await runtime.runPromise(receivePhotoGraphEvent(raw))
      return "accepted"
    } catch {
      return "refused"
    }
  },
  async observe(key) {
    const runtime = graphOf(key)
    return await runtime.runPromise(currentPhotoGraphIndex())
  },
  async [Symbol.asyncDispose]() {
    for (const runtime of graphs.values()) await runtime.dispose()
    graphs.clear()
  },
}

export const options: Options<PhotoGraphIndex> = { keys: ["a", "b"] }
