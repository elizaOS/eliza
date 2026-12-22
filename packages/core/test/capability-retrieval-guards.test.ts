import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  retrieveCapabilitiesOrThrow,
  type CapabilityCatalogEntry,
  type RetrieveCapabilitiesInput,
} from "../src/capabilities/retrieval.vibe"

const CATALOG: CapabilityCatalogEntry[] = [
  {
    capabilityId: "wallet.send",
    domain: "wallet",
    summary: "Send tokens between accounts",
    keywords: ["send", "transfer"],
    operations: ["send"],
    promptTokenEstimate: 120,
  },
  {
    capabilityId: "messaging.send",
    domain: "messaging",
    summary: "Send messages to recipients",
    keywords: ["send", "message"],
    operations: ["send"],
    promptTokenEstimate: 100,
  },
]

describe("capability retrieval ambiguity and input guards", () => {
  it.live("still reports cross-domain ambiguity when limit is 1", () =>
    Effect.promise(async () => {
      const out = retrieveCapabilitiesOrThrow({
        catalog: CATALOG,
        intentText: "send now",
        limit: 1,
      })
      expect(out.results).toHaveLength(1)
      expect(out.ambiguity.ambiguous).toBe(true)
      expect(out.ambiguity.margin).toBe(0)
      expect(out.ambiguity.contenders).toEqual(["messaging.send", "wallet.send"])
    }),
  )

  it.live("rejects unsafe integer limits and malformed catalog/intent inputs with structured errors", () =>
    Effect.promise(async () => {
      expect(() =>
        retrieveCapabilitiesOrThrow({
          catalog: CATALOG,
          intentText: "send",
          limit: 1e30,
        }),
      ).toThrow(/positive safe integer/)

      expect(() =>
        retrieveCapabilitiesOrThrow({
          catalog: null as unknown as CapabilityCatalogEntry[],
          intentText: "send",
        }),
      ).toThrow(/must be an array/)

      expect(() =>
        retrieveCapabilitiesOrThrow({
          catalog: CATALOG,
          intentText: null as unknown as string,
        }),
      ).toThrow(/intentText must be a string/)

      expect(() =>
        retrieveCapabilitiesOrThrow(null as unknown as RetrieveCapabilitiesInput),
      ).toThrow(/input must be an object/)
    }),
  )
})
