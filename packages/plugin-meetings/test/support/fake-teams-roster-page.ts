export type FakeTeamsRosterItem = {
  readonly label: string
  readonly avatar: boolean
}

type FakeMenuItem = {
  readonly textContent: string
  getAttribute: (name: string) => string | null
  querySelector: (sel: string) => object | null
}

export function fakeTeamsRosterPage(items: readonly FakeTeamsRosterItem[]) {
  const menuItems: FakeMenuItem[] = items.map((item) => ({
    textContent: item.label,
    getAttribute: (name: string) => (name === "aria-label" ? item.label : null),
    querySelector: (sel: string) => (item.avatar && sel === "img" ? {} : null),
  }))
  const doc = {
    querySelectorAll: (sel: string): FakeMenuItem[] => (sel === '[role="menuitem"]' ? menuItems : []),
  }
  return {
    evaluate: <T>(fn: (bot: string) => T, bot: string): Promise<T> => {
      const globals = globalThis as Record<string, unknown>
      const prev = globals.document
      globals.document = doc
      try {
        return Promise.resolve(fn(bot))
      } finally {
        if (prev === undefined) delete globals.document
        else globals.document = prev
      }
    },
  }
}
