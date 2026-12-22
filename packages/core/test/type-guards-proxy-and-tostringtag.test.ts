import { describe, expect, it } from "vitest";
import { hasPlainObjectTag, isObjectRecord, isPlainObject } from "../src/utils/type-guards.vibe";

describe("type-guards Proxy and Symbol.toStringTag hardening", () => {
  it("fails closed on revoked/hostile Proxies and spoofed Symbol.toStringTag", () => {
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(isPlainObject(revoked)).toBe(false);
    expect(isObjectRecord(revoked)).toBe(false);
    expect(hasPlainObjectTag(revoked)).toBe(false);

    const throwingProtoProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("proto trap");
        },
      },
    );
    expect(isPlainObject(throwingProtoProxy)).toBe(false);

    const throwingTag = Object.defineProperty({}, Symbol.toStringTag, {
      get() {
        throw new Error("tag trap");
      },
    });
    expect(hasPlainObjectTag(throwingTag)).toBe(false);

    const spoofedDate = Object.assign(new Date(), { [Symbol.toStringTag]: "Object" });
    expect(hasPlainObjectTag(spoofedDate)).toBe(false);

    const spoofedMap = Object.defineProperty(new Map(), Symbol.toStringTag, {
      value: "Object",
      configurable: true,
    });
    expect(hasPlainObjectTag(spoofedMap)).toBe(false);

    // Legitimate plain and null-prototype objects remain accepted
    expect(isPlainObject({ a: 1 })).toBe(true);
    expect(isPlainObject(Object.create(null))).toBe(true);
    expect(hasPlainObjectTag({ a: 1 })).toBe(true);
    expect(hasPlainObjectTag(Object.create(null))).toBe(true);
  });
});
