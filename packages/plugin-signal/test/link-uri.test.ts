// spec/signal/account.md, "Story: Create, link, manage and migrate my Signal account safely"
import { assert, it } from "@effect/vitest"
import { parseSignalLinkUri } from "../src/account/wire.ts"

it('reads the link-device URI its scheme and host case name, and no other shape (spec/signal/account.md, "Story: Create, link, manage and migrate my Signal account safely")', () => {
  assert.deepStrictEqual(
    parseSignalLinkUri("sgnl://linkdevice?uuid=abc-123&pub_key=xyz_789"),
    { uuid: "abc-123", pubKey: "xyz_789" },
  )
  assert.deepStrictEqual(
    parseSignalLinkUri("SGNL://LINKDEVICE?uuid=abc-123&pub_key=xyz_789"),
    { uuid: "abc-123", pubKey: "xyz_789" },
  )
  assert.isUndefined(parseSignalLinkUri("sgnl://user@linkdevice?uuid=abc&pub_key=xyz"))
  assert.isUndefined(parseSignalLinkUri("sgnl://linkdevice:8443?uuid=abc&pub_key=xyz"))
  assert.isUndefined(parseSignalLinkUri("sgnl://linkdevice/path?uuid=abc&pub_key=xyz"))
  assert.isUndefined(parseSignalLinkUri("sgnl://linkdevice?uuid=abc&pub_key=xyz#fragment"))
  assert.isUndefined(parseSignalLinkUri("sgnl://linkdevice?uuid=first&uuid=second&pub_key=xyz"))
  assert.isUndefined(parseSignalLinkUri("sgnl://linkdevice?uuid=abc&pub_key=one&pub_key=two"))
  assert.isUndefined(parseSignalLinkUri("sgnl://linkdevice?uuid=a%20b&pub_key=xyz"))
  assert.isUndefined(parseSignalLinkUri("sgnl://linkdevice?uuid=abc&pub_key=x%20y"))
  assert.isUndefined(parseSignalLinkUri("https://linkdevice?uuid=abc&pub_key=xyz"))
  assert.isUndefined(parseSignalLinkUri("sgnl://linkdevice?uuid=abc"))
})
