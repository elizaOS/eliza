// spec/clock/alarms.md, "Story: Manage my alarms"; spec/clock/timers.md, "Story: Run multiple countdown timers"; spec/clock/world.md, "Story: Track times around the world"
import { Effect, FileSystem, PlatformError } from "effect"

const notFound = (path: string) =>
  PlatformError.systemError({ _tag: "NotFound", module: "FileSystem", method: "readFileString", pathOrDescriptor: path })

export function memoryFileSystem() {
  const files = new Map<string, string>()
  return {
    clear() {
      files.clear()
    },
    layer: FileSystem.layerNoop({
      makeDirectory: () => Effect.void,
      exists: (path) => Effect.sync(() => files.has(path)),
      readFileString: (path) => Effect.suspend(() => {
        const value = files.get(path)
        return value === undefined ? Effect.fail(notFound(path)) : Effect.succeed(value)
      }),
      writeFileString: (path, data) => Effect.sync(() => {
        files.set(path, data)
      }),
      rename: (from, to) => Effect.sync(() => {
        const value = files.get(from)
        if (value !== undefined) {
          files.set(to, value)
          files.delete(from)
        }
      }),
    }),
  }
}
