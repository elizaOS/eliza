export type FakeMeetStateParticipant = {
  readonly name: string
  readonly speaking: boolean
}

type FakeElement = {
  readonly textContent: string
  querySelector: (sel: string) => FakeElement | null
  readonly parentElement: FakeElement | null
}

export function fakeMeetStatePage(participants: readonly FakeMeetStateParticipant[]) {
  const body: FakeElement = {
    textContent: "",
    querySelector: () => null,
    parentElement: null,
  }
  const nameSpans: FakeElement[] = participants.map((p) => ({
    textContent: p.name,
    querySelector: () => null,
    parentElement: body,
  }))
  const indicators: FakeElement[] = participants
    .filter((p) => p.speaking)
    .map((p) => {
      const label: FakeElement = { textContent: p.name, querySelector: () => null, parentElement: body }
      return { textContent: "", querySelector: () => label, parentElement: body }
    })
  const doc = {
    body,
    querySelectorAll: (sel: string): FakeElement[] => {
      if (sel === "span.notranslate") return nameSpans
      if (sel === "[data-audio-level]") return indicators
      return []
    },
  }
  return {
    evaluate: <T>(
      fn: (arg: { namesSel: string[]; speakSel: string[]; self: string }) => T,
      arg: { namesSel: string[]; speakSel: string[]; self: string },
    ): Promise<T> => {
      const globals = globalThis as Record<string, unknown>
      const prev = globals.document
      globals.document = doc
      try {
        return Promise.resolve(fn(arg))
      } finally {
        if (prev === undefined) delete globals.document
        else globals.document = prev
      }
    },
  }
}
