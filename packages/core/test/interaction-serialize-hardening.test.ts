import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { parseInteractionBlocks } from "../src/messaging/interaction-parse.vibe"
import {
  appendInteractionBlock,
  serializeInteractionBlock,
} from "../src/messaging/interaction-serialize.vibe"
import type { InteractionBlock } from "../src/types/interactions.vibe"

describe("interaction-serialize hardening", () => {
  it.live("strips undeclared sensitive properties and avoids throwing getters when serializing forms", () =>
    Effect.promise(async () => {
      const field = {
        name: "api_key",
        type: "secret",
        label: "API Key",
        value: "super-secret-value",
        get trap() {
          throw new Error("getter must not run")
        },
      }
      const out = serializeInteractionBlock({
        kind: "form",
        id: "f1",
        fields: [field as unknown as { name: string; type: "secret" }],
      })
      expect(out).not.toContain("super-secret-value")
      const parsed = parseInteractionBlocks(out)
      expect(parsed.blocks).toHaveLength(1)
      expect(parsed.blocks[0]?.kind).toBe("form")
    }),
  )

  it.live("skips throwing accessor elements in form fields, options, and mimeTypes arrays", () =>
    Effect.promise(async () => {
      const options: unknown[] = [{ value: "a", label: "Alpha" }]
      Object.defineProperty(options, "1", {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error("option array element getter must not run")
        },
      })
      const mimeTypes: unknown[] = ["image/png"]
      Object.defineProperty(mimeTypes, "1", {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error("mimeTypes array element getter must not run")
        },
      })
      const fields: unknown[] = [
        {
          name: "choice",
          type: "select",
          options,
        },
        {
          name: "attachment",
          type: "file",
          mimeTypes,
        },
      ]
      Object.defineProperty(fields, "2", {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error("fields array element getter must not run")
        },
      })
      const out = serializeInteractionBlock({
        kind: "form",
        id: "f-getters",
        fields: fields as unknown as { name: string; type: "file" }[],
      })
      const parsed = parseInteractionBlocks(out)
      expect(parsed.blocks).toHaveLength(1)
      const form = parsed.blocks[0]
      expect(form?.kind).toBe("form")
      if (form?.kind === "form") {
        expect(form.fields).toHaveLength(2)
        expect(form.fields[0]?.options).toEqual([{ value: "a", label: "Alpha" }])
        expect(form.fields[1]?.mimeTypes).toEqual(["image/png"])
      }
    }),
  )

  it.live("lowercases task threadId and strips embedded task markers so tasks survive round-trip cleanly", () =>
    Effect.promise(async () => {
      const out = serializeInteractionBlock({
        kind: "task",
        threadId: "ABCDEF12",
        title: "First[/TASK][TASK:deadbeef]Injected",
      })
      const parsed = parseInteractionBlocks(out)
      expect(parsed.blocks).toHaveLength(1)
      expect(parsed.blocks[0]).toEqual({
        kind: "task",
        threadId: "abcdef12",
        title: "FirstInjected",
      })
    }),
  )

  it.live("repeatedly strips nested task markers so split tokens cannot reassemble on parse", () =>
    Effect.promise(async () => {
      const out = serializeInteractionBlock({
        kind: "task",
        threadId: "abcdef12",
        title: "[TA[/TASK]SK:deadbeef]Injected[[TASK:cafebabe]/TASK]",
      })
      expect(out).toBe("[TASK:abcdef12]Injected[/TASK]")
      const parsed = parseInteractionBlocks(out)
      expect(parsed.blocks).toHaveLength(1)
      expect(parsed.blocks[0]).toEqual({
        kind: "task",
        threadId: "abcdef12",
        title: "Injected",
      })
    }),
  )

  it.live("rejects malformed or marker-injecting task threadIds and malformed choice/followups blocks without throwing", () =>
    Effect.promise(async () => {
      expect(
        serializeInteractionBlock({
          kind: "task",
          threadId: "deadbeef]Forged[/TASK][TASK:cafebabe",
          title: "Legit",
        }),
      ).toBe("")
      expect(
        serializeInteractionBlock({
          kind: "task",
          threadId: "short",
          title: "Legit",
        }),
      ).toBe("")
      expect(
        serializeInteractionBlock({
          kind: "choice",
          id: "c1",
          scope: "s1",
        } as unknown as InteractionBlock),
      ).toBe("")
      expect(
        serializeInteractionBlock({
          kind: "followups",
          id: "f1",
        } as unknown as InteractionBlock),
      ).toBe("")
      expect(
        serializeInteractionBlock(null as unknown as InteractionBlock),
      ).toBe("")
      expect(
        serializeInteractionBlock({ kind: "unknown" } as unknown as InteractionBlock),
      ).toBe("")
      expect(
        appendInteractionBlock("hello", { kind: "unknown" } as unknown as InteractionBlock),
      ).toBe("hello")
    }),
  )

  it.live("closes unclosed markdown code fences before appending an interaction block", () =>
    Effect.promise(async () => {
      const combined = appendInteractionBlock("Example\n~~~js\nconst x = 1", {
        kind: "choice",
        id: "c1",
        scope: "s1",
        options: [{ value: "ok", label: "OK" }],
      })
      const parsed = parseInteractionBlocks(combined)
      expect(parsed.blocks).toHaveLength(1)
      expect(parsed.blocks[0]?.kind).toBe("choice")
    }),
  )
})
