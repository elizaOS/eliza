import { describe, expect, it } from "vitest";
import { ledgerAfter } from "../../remote/warm.ts";
import type { Ledger } from "../../remote/packs.ts";

const ledger = (reads: Ledger["reads"]): Ledger => ({ box: "bx", imported: {}, published: [], fresh: [], reads });

describe("ledger after an exchange", () => {
  it("keeps a read format the exchange returned beside the ones harvests learned", () => {
    const before = ledger({ a: "plain" });
    const returned = ledger({ a: "plain", b: "keyed" });
    const now = ledger({ a: "keyed" });
    expect(ledgerAfter(before, returned, now).reads).toEqual({ a: "keyed", b: "keyed" });
  });
  it("still takes the returned ledger whole when nothing was learned meanwhile", () => {
    expect(ledgerAfter(ledger({}), ledger({ b: "plain" }), ledger({})).reads).toEqual({ b: "plain" });
  });
});
