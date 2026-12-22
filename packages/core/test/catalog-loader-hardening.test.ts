import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  RegistryValidationError,
  indexEntries,
  loadRegistryFromRawEntriesOrThrow,
  mergeWithRuntime,
} from "../src/catalog/loader.vibe"
import type { PluginEntry } from "../src/catalog/schema.vibe"

function makePlugin(overrides: Partial<PluginEntry> = {}): PluginEntry {
  return {
    id: "test-plugin",
    kind: "plugin",
    name: "Original Name",
    description: "Original Description",
    npmName: "@elizaos/plugin-test",
    render: {
      group: "core",
      groupOrder: 1,
    },
    ...overrides,
  } as PluginEntry
}

describe("catalog loader hardening", () => {
  it.live("wraps getter exceptions during safeParse in RegistryValidationError with file context", () =>
    Effect.promise(async () => {
      const trap = {
        get kind() {
          throw new Error("getter exploded")
        },
      }
      let caught: unknown
      try {
        await loadRegistryFromRawEntriesOrThrow([{ file: "bad-entry.json", data: trap }])
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(RegistryValidationError)
      expect((caught as RegistryValidationError).file).toBe("bad-entry.json")
    }),
  )

  it.live("snapshots the entries array in indexEntries so caller mutations cannot desync registry.all", () =>
    Effect.promise(async () => {
      const entries = [makePlugin()]
      const registry = indexEntries(entries)
      entries.pop()
      expect(registry.all).toHaveLength(1)
      expect(registry.byId.get("test-plugin")?.name).toBe("Original Name")
    }),
  )

  it.live("prevents prior RegistryView overlays from overwriting updated authoritative RegistryEntry metadata", () =>
    Effect.promise(async () => {
      const original = makePlugin({ name: "Old Name", description: "Old Desc" })
      const priorViews = mergeWithRuntime([original], [
        {
          id: original.id,
          enabled: true,
          configured: true,
          isActive: true,
          validationErrors: [],
          validationWarnings: [],
          installedVersion: "1.0.0",
        },
      ])
      const updated = makePlugin({ name: "New Name", description: "New Desc" })
      const merged = mergeWithRuntime([updated], priorViews)
      expect(merged[0]?.name).toBe("New Name")
      expect(merged[0]?.description).toBe("New Desc")
      expect(merged[0]?.enabled).toBe(true)
      expect(merged[0]?.installedVersion).toBe("1.0.0")
    }),
  )
})
