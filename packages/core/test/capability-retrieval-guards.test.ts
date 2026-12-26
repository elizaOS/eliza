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

  it.live("rejects malformed catalog entry fields with INVALID_CAPABILITY_RETRIEVAL_INPUT instead of TypeError", () =>
    Effect.promise(async () => {
      const base = CATALOG[0]
      const sparse = new Array<string>(2)
      sparse[1] = "send"

      const badEntries: unknown[] = [
        { capabilityId: "x.send", promptTokenEstimate: 10 },
        { ...base, domain: 123 },
        { ...base, summary: null },
        { ...base, keywords: "send" },
        { ...base, keywords: ["send", 42] },
        { ...base, keywords: sparse },
        { ...base, operations: null },
        { ...base, operations: ["send", undefined] },
        { ...base, operations: sparse },
      ]

      for (const bad of badEntries) {
        let caught: unknown
        try {
          retrieveCapabilitiesOrThrow({
            catalog: [bad as CapabilityCatalogEntry],
            intentText: "send",
          })
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(Error)
        expect((caught as { code?: string }).code).toBe("INVALID_CAPABILITY_RETRIEVAL_INPUT")
      }
    }),
  )
})
