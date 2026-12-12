export type FakeMeetStateParticipant = {
  readonly name: string
  readonly speaking: boolean
}

type FakeElement = {
  readonly textContent: string
  querySelector: (sel: string) => FakeElement | null
  querySelectorAll?: (sel: string) => FakeElement[]
  getAttribute?: (attr: string) => string | null
  readonly outerHTML?: string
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

export type FakeGoogleParticipant = {
  readonly name: string
  readonly participantId?: string
  readonly selfNameAttr?: string | null
  readonly labelOnly?: boolean
}

export function fakeGoogleParticipantPage(participants: readonly FakeGoogleParticipant[]) {
  const body: FakeElement = {
    textContent: "",
    querySelector: () => null,
    parentElement: null,
  }
  const built = participants.map((p, index) => {
    const selfNameAttr = p.selfNameAttr === undefined ? p.name : p.selfNameAttr
    const label: FakeElement = {
      textContent: p.name,
      getAttribute: (attr: string) => (attr === "data-self-name" ? selfNameAttr : null),
      outerHTML: `<span data-self-name="${selfNameAttr ?? ""}">${p.name}</span>`,
      querySelector: () => null,
      querySelectorAll: () => [],
      parentElement: body,
    }
    const tile: FakeElement = {
      textContent: p.name,
      getAttribute: (attr: string) =>
        attr === "data-participant-id" ? (p.participantId ?? `participant-${index}`) : null,
      outerHTML: `<div data-participant-id="${p.participantId ?? `participant-${index}`}">${p.name}</div>`,
      querySelector: (sel: string) =>
        sel.includes("data-self-name") || sel.includes("span.notranslate") ? label : null,
      querySelectorAll: () => [],
      parentElement: body,
    }
    return { label, tile: p.labelOnly ? null : tile }
  })
  const labels = built.map((b) => b.label)
  const tiles = built.flatMap((b) => (b.tile === null ? [] : [b.tile]))
  const doc = {
    body,
    querySelectorAll: (sel: string): FakeElement[] => {
      if (sel.includes("data-participant-id")) return tiles
      if (sel === "[data-self-name]") return labels
      return []
    },
  }
  return {
    evaluate: <T>(
      fn: (arg: { sels: string[]; self: string }) => T,
      arg: { sels: string[]; self: string },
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
