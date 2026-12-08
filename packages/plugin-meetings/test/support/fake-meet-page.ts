export type FakeMeetTile = {
  readonly tag: string
  readonly attrs: Record<string, string>
  readonly classes: readonly string[]
}

function matchesSelector(tile: FakeMeetTile, sel: string): boolean {
  switch (sel) {
    case "div[data-participant-id]":
      return tile.tag === "div" && "data-participant-id" in tile.attrs
    case "[data-participant-id]":
      return "data-participant-id" in tile.attrs
    case '[aria-label*="participant"]':
      return (tile.attrs["aria-label"] ?? "").includes("participant")
    case "[data-self-name]":
      return "data-self-name" in tile.attrs
    case ".participant-tile":
      return tile.classes.includes("participant-tile")
    case ".video-tile":
      return tile.classes.includes("video-tile")
    default:
      return false
  }
}

export function fakeMeetPage(tiles: readonly FakeMeetTile[]) {
  const doc = {
    querySelectorAll: (sel: string) =>
      tiles
        .filter((tile) => matchesSelector(tile, sel))
        .map((tile) => ({
          getAttribute: (name: string) => tile.attrs[name] ?? null,
          outerHTML: `<div>${tile.attrs["data-participant-id"] ?? tile.attrs["data-self-name"] ?? "tile"}</div>`,
        })),
  }
  return {
    evaluate: async <T>(fn: (arg: string[]) => T, arg: string[]): Promise<T> => {
      const globals = globalThis as Record<string, unknown>
      const prev = globals.document
      globals.document = doc
      try {
        return fn(arg)
      } finally {
        if (prev === undefined) delete globals.document
        else globals.document = prev
      }
    },
  }
}
