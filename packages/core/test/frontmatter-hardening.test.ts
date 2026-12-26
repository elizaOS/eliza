import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { parseFrontmatterDocument } from "../src/markdown/frontmatter.vibe"

describe("markdown/frontmatter hardening", () => {
  it.live("rejects YAML escaped NUL bytes decoded into parsed keys or values", () =>
    Effect.promise(async () => {
      const valNul = parseFrontmatterDocument('---\nkey: "\\u0000"\n---\nbody')
      expect(valNul.kind).toBe("invalid")
      if (valNul.kind === "invalid") expect(valNul.code).toBe("nul-byte")

      const keyNul = parseFrontmatterDocument('---\n"a\\0b": 1\n---\nbody')
      expect(keyNul.kind).toBe("invalid")
      if (keyNul.kind === "invalid") expect(keyNul.code).toBe("nul-byte")
    }),
  )

  it.live("rejects distinct YAML keys that collide once converted to JavaScript object property names", () =>
    Effect.promise(async () => {
      const numVsStr = parseFrontmatterDocument('---\n1: first\n"1": second\n---')
      expect(numVsStr.kind).toBe("invalid")
      if (numVsStr.kind === "invalid") expect(numVsStr.code).toBe("invalid-yaml")

      const boolVsStr = parseFrontmatterDocument('---\ntrue: first\n"true": second\n---')
      expect(boolVsStr.kind).toBe("invalid")
      if (boolVsStr.kind === "invalid") expect(boolVsStr.code).toBe("invalid-yaml")
    }),
  )

  it.live("preserves trailing newlines on keep-chomping (|+) block scalars before closing delimiter", () =>
    Effect.promise(async () => {
      const res = parseFrontmatterDocument("---\nk: |+\n  hi\n\n---\nbody")
      expect(res.kind).toBe("parsed")
      if (res.kind === "parsed") {
        expect(res.frontmatter.k).toBe("hi\n\n")
        expect(res.body).toBe("body")
      }
    }),
  )
})
