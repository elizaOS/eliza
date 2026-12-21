// spec/core/messaging.md, "Story: Dispatch through a selected connector account"
import { assert, it } from "@effect/vitest"
import {
  BUTTON_INTERACTION_PROFILE,
  CONVERSATIONAL_INTERACTION_PROFILE,
  FIRST_PARTY_INTERACTION_CONNECTOR_AUDIT,
  RICH_INTERACTION_PROFILE,
  renderFirstPartyInteractionCapabilityMatrixOrThrow,
} from "../src/messaging/interaction-profile-catalog.vibe"

function assertDeepFrozen(value: unknown, path: string): void {
  if (value === null || typeof value !== "object") return
  assert.strictEqual(Object.isFrozen(value), true, `${path} must be frozen`)
  for (const key of Object.getOwnPropertyNames(value)) {
    assertDeepFrozen((value as Record<string, unknown>)[key], `${path}.${key}`)
  }
}

it("interaction profile catalog does not share nested object or array references across templates", () => {
  assert.notStrictEqual(
    CONVERSATIONAL_INTERACTION_PROFILE.blocks.form,
    BUTTON_INTERACTION_PROFILE.blocks.form,
  )
  assert.notStrictEqual(
    CONVERSATIONAL_INTERACTION_PROFILE.blocks.secret,
    BUTTON_INTERACTION_PROFILE.blocks.secret,
  )
  assert.notStrictEqual(
    CONVERSATIONAL_INTERACTION_PROFILE.limits.attachments,
    BUTTON_INTERACTION_PROFILE.limits.attachments,
  )
  assert.notStrictEqual(
    CONVERSATIONAL_INTERACTION_PROFILE.limits.attachments.mimeTypes,
    BUTTON_INTERACTION_PROFILE.limits.attachments.mimeTypes,
  )
  assert.notStrictEqual(
    CONVERSATIONAL_INTERACTION_PROFILE.limits.lists,
    BUTTON_INTERACTION_PROFILE.limits.lists,
  )
  assert.notStrictEqual(
    CONVERSATIONAL_INTERACTION_PROFILE.limits.modals,
    BUTTON_INTERACTION_PROFILE.limits.modals,
  )
  assert.notStrictEqual(
    CONVERSATIONAL_INTERACTION_PROFILE.limits.forms,
    BUTTON_INTERACTION_PROFILE.limits.forms,
  )
  assert.notStrictEqual(
    CONVERSATIONAL_INTERACTION_PROFILE.limits.edits,
    BUTTON_INTERACTION_PROFILE.limits.edits,
  )
  assert.notStrictEqual(
    CONVERSATIONAL_INTERACTION_PROFILE.limits.threads,
    BUTTON_INTERACTION_PROFILE.limits.threads,
  )
})

it("interaction profile templates are deeply frozen including secret delivery modes and limits", () => {
  assertDeepFrozen(CONVERSATIONAL_INTERACTION_PROFILE, "CONVERSATIONAL_INTERACTION_PROFILE")
  assertDeepFrozen(BUTTON_INTERACTION_PROFILE, "BUTTON_INTERACTION_PROFILE")
  assertDeepFrozen(RICH_INTERACTION_PROFILE, "RICH_INTERACTION_PROFILE")
  assert.throws(() => {
    ;(BUTTON_INTERACTION_PROFILE.blocks.secret.modes as string[]).push("native")
  }, TypeError)
  assert.throws(() => {
    ;(CONVERSATIONAL_INTERACTION_PROFILE.limits.attachments.mimeTypes as string[]).push("text/html")
  }, TypeError)
  assert.deepStrictEqual(BUTTON_INTERACTION_PROFILE.blocks.secret.modes, ["sensitive-request"])
})

it("FIRST_PARTY_INTERACTION_CONNECTOR_AUDIT and all entries are deeply frozen", () => {
  assertDeepFrozen(
    FIRST_PARTY_INTERACTION_CONNECTOR_AUDIT,
    "FIRST_PARTY_INTERACTION_CONNECTOR_AUDIT",
  )
  assert.throws(() => {
    ;(FIRST_PARTY_INTERACTION_CONNECTOR_AUDIT as unknown as unknown[]).push({
      plugin: "evil",
      registrationSite: "evil",
      source: "evil",
      targetKind: "room",
      profileFamily: "button-native",
      note: "injected",
    })
  }, TypeError)
  assert.throws(() => {
    ;(FIRST_PARTY_INTERACTION_CONNECTOR_AUDIT[0] as { profileFamily: string }).profileFamily = "read-only"
  }, TypeError)
})

it("renderFirstPartyInteractionCapabilityMatrixOrThrow remains deterministic and unaffected by attempted mutations", () => {
  const before = renderFirstPartyInteractionCapabilityMatrixOrThrow()
  try {
    ;(CONVERSATIONAL_INTERACTION_PROFILE.blocks.choice.modes as string[]).push("native")
  } catch {
    // expected under freeze
  }
  try {
    ;(FIRST_PARTY_INTERACTION_CONNECTOR_AUDIT[0] as { source: string }).source = "tampered"
  } catch {
    // expected under freeze
  }
  const after = renderFirstPartyInteractionCapabilityMatrixOrThrow()
  assert.strictEqual(after, before)
  assert.strictEqual(after.includes("# First-party interaction capability baseline"), true)
  assert.strictEqual(after.includes("discord"), true)
  assert.strictEqual(after.includes("telegram"), true)
})
