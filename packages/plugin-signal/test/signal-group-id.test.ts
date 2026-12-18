import { assert, it } from "@effect/vitest"
import { normalizeWireChatId } from "../src/account/backend-shared.ts"

it("keeps distinct standard-base64 group ids distinct as wire ids", () => {
  // Signal group ids arrive from the bridge as standard base64 (with +, / and
  // = padding). Stripping those characters collapses different groups onto
  // one wire id, merging their chats and routing sends to the wrong group.
  const a = normalizeWireChatId("group:ab+cd/ef==")
  const b = normalizeWireChatId("group:abcd/ef==")
  const c = normalizeWireChatId("group:ab+cd-ef==")
  assert.strictEqual(a, "group:ab-cd_ef")
  assert.notStrictEqual(a, b)
  assert.notStrictEqual(a, c)
  // Already-canonical ids are unchanged.
  assert.strictEqual(normalizeWireChatId("group:team-1_2"), "group:team-1_2")
  assert.strictEqual(normalizeWireChatId("note:self"), "note:self")
})
