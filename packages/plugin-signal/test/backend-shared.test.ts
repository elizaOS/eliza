import { assert, describe, it } from "@effect/vitest"
import { normalizeWireChatId } from "../src/account/backend-shared.ts"

describe("normalizeWireChatId", () => {
  it('reads a wire chat id prefix spelled in another case as the chat it names (spec/signal/chats.md, "Story: Browse, filter, search and manage my Signal chats and message requests")', () => {
    const uuid = "123E4567-E89B-12D3-A456-426614174000"
    assert.strictEqual(normalizeWireChatId(`ACI:${uuid}`), `aci:${uuid.toLowerCase()}`)
    assert.strictEqual(normalizeWireChatId("Group:AbC123"), "group:AbC123")
    assert.strictEqual(normalizeWireChatId("NOTE:SELF"), "note:self")
    assert.strictEqual(normalizeWireChatId(`aci:${uuid}`), `aci:${uuid.toLowerCase()}`)
  })
})
