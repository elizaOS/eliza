import { describe, expect, it } from "vitest";
import { parseShareGrantList } from "../src/access-control/memory-scope.vibe";

const VALID_ID = "11111111-1111-4111-8111-111111111111";
const GRANTER_ID = "22222222-2222-4222-8222-222222222222";

describe("parseShareGrantList hardening", () => {
  it("rejects prototype-inherited grants, array entries, getter properties, and hostile Proxies", () => {
    const inherited = Object.create({ entityId: VALID_ID, mode: "full", grantedBy: GRANTER_ID, grantedAtMs: 100 });
    const arrayEntry = Object.assign([], { entityId: VALID_ID, mode: "full" });
    const getterGrant = {
      get entityId() {
        return VALID_ID;
      },
      mode: "full",
    };
    const throwingProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error("trap");
        },
      },
    );
    const lengthThrowingProxy = new Proxy([] as unknown[], {
      get(target, prop, receiver) {
        if (prop === "length") throw new Error("length trap");
        return Reflect.get(target, prop, receiver);
      },
    });
    const sparse: unknown[] = [];
    sparse.length = 2;
    sparse[1] = { entityId: VALID_ID, mode: "redacted" };

    expect(parseShareGrantList([inherited, arrayEntry, getterGrant, throwingProxy])).toEqual([]);
    expect(parseShareGrantList(lengthThrowingProxy)).toEqual([]);
    expect(parseShareGrantList(sparse)).toEqual([{ entityId: VALID_ID, mode: "redacted" }]);
  });

  it("drops non-finite and negative grantedAtMs while preserving finite non-negative timestamps", () => {
    const res = parseShareGrantList([
      { entityId: VALID_ID, mode: "full", grantedAtMs: Number.NaN },
      { entityId: VALID_ID, mode: "full", grantedAtMs: Number.POSITIVE_INFINITY },
      { entityId: VALID_ID, mode: "full", grantedAtMs: -1 },
      { entityId: VALID_ID, mode: "full", grantedBy: GRANTER_ID, grantedAtMs: 0 },
      { entityId: VALID_ID, mode: "redacted", grantedAtMs: 1700000000000 },
    ]);
    expect(res).toEqual([
      { entityId: VALID_ID, mode: "full" },
      { entityId: VALID_ID, mode: "full" },
      { entityId: VALID_ID, mode: "full" },
      { entityId: VALID_ID, mode: "full", grantedBy: GRANTER_ID, grantedAtMs: 0 },
      { entityId: VALID_ID, mode: "redacted", grantedAtMs: 1700000000000 },
    ]);
  });
});
