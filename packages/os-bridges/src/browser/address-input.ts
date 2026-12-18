//@ backend dafny
// spec/os/browser/address.md, "Typed text is an address to open, words to search for, or a refusal with its reason"; spec/os/browser/address.md, "Only an HTTP or HTTPS address that parsed without credentials is ever opened"; spec/os/browser/address.md, "A search never carries an at sign to the search provider"
import { type AddressFacts, type AddressRefusal, type DefaultProtocol, classifyAddress } from "../../gen/os__browser__address.ts";

// eslint-disable-next-line no-control-regex
export function addressNameText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function addressNameSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const addressNameValueIdFields = new Set(["tag", "reason", "kind", "typedScheme", "fallback", "source"])
const addressNameValueSourceFields = new Set([])
export function addressNameValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (addressNameValueIdFields.has(field)) return addressNameText(value)
    if (addressNameValueSourceFields.has(field)) return addressNameSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(addressNameValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = addressNameText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (addressNameValueIdFields.has(field) || addressNameValueSourceFields.has(field)) ? field : clean
      const cleaned = addressNameValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function addressNameName(value: unknown): string {
  return typeof value === "string" ? addressNameText(value) : ""
}

export type AddressRefusalReason = "empty" | "invalid-input" | "invalid-url" | "credentials" | "unsupported-protocol";

export type BrowserAddressInput =
  | { kind: "url"; href: string }
  | { kind: "search"; query: string }
  | { kind: "rejected"; reason: AddressRefusalReason };

//@ pure
export function refusalReason(reason: AddressRefusal): AddressRefusalReason {
  switch (addressNameText(reason) as AddressRefusal) {
    case "EmptyAddress": return "empty";
    case "InvalidAddressInput": return "invalid-input";
    case "InvalidAddressUrl": return "invalid-url";
    case "AddressCredentials": return "credentials";
    case "UnsupportedProtocol": return "unsupported-protocol";
  }
}

//@ pure
export function browserAddressInput(facts: AddressFacts, fallback: DefaultProtocol): BrowserAddressInput {
  //@ ensures facts.blank ==> \result.kind === "rejected" && \result.reason === "empty"
  //@ ensures (facts.hasControl && !facts.blank) ==> \result.kind === "rejected" && \result.reason === "invalid-input"
  //@ ensures \result.kind === "url" ==> facts.parses && !facts.userInfo && !facts.hasControl && schemeFor(facts, fallback) !== "OtherScheme" && \result.href === facts.href
  //@ ensures (\result.kind === "url" && !explicitScheme(facts)) ==> schemeFor(facts, fallback) === defaultScheme(fallback)
  //@ ensures (explicitScheme(facts) && facts.typedScheme === "OtherScheme") ==> \result.kind !== "url"
  //@ ensures \result.kind === "search" ==> !facts.hasAt && \result.query === facts.text
  const result = addressNameValue(classifyAddress(addressNameValue(facts) as AddressFacts, addressNameText(fallback) as DefaultProtocol)) as ReturnType<typeof classifyAddress>;
  switch (addressNameText(result.tag) as typeof result.tag) {
    case "AddressUrl": return { kind: "url", href: result.href };
    case "AddressSearch": return { kind: "search", query: result.query };
    case "AddressRejected": return { kind: "rejected", reason: refusalReason(result.reason) };
  }
}
