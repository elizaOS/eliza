import { describe, expect, it } from "vitest";
import {
  cleanExpr,
  evaluateGuardClause,
  shortGuardSnippet,
  splitGuardClauses,
} from "../src/page/guardClauses.ts";

const verdict = (clause: string, state: unknown) =>
  evaluateGuardClause(clause, state, undefined, undefined).status;

describe("studio guard clauses are read as written", () => {
  it("evaluates decimal literals", () => {
    expect(verdict("s.price == 1.5", { price: 1.5 })).toBe("ok");
    expect(verdict("s.ratio > 0.5", { ratio: 0.9 })).toBe("ok");
    expect(verdict("s.ratio > 0.5", { ratio: 0.4 })).toBe("bad");
  });

  it("evaluates quoted strings with dots and spaces, and labels them verbatim", () => {
    expect(verdict('s.name == "a.b"', { name: "a.b" })).toBe("ok");
    expect(verdict('s.name == "Ada Lovelace"', { name: "Ada Lovelace" })).toBe("ok");
    expect(cleanExpr('s.name == "a.b"')).toBe('name == "a.b"');
  });

  it("splits only on the ands that join clauses", () => {
    expect(splitGuardClauses('s.note == "fish and chips" and s.open')).toEqual([
      's.note == "fish and chips"',
      "s.open",
    ]);
    expect(splitGuardClauses("(s.a and s.b) and s.c")).toEqual(["(s.a and s.b)", "s.c"]);
  });

  it("never coerces a verdict through String() or the prototype chain", () => {
    expect(verdict("s.tags == milk", { tags: ["milk"] })).toBe("unknown");
    expect(verdict("s.done == true", { done: "true" })).toBe("unknown");
    expect(verdict("s.toString == x", {})).toBe("unknown");
  });

  it("keeps a parenthesised clause in the edge snippet", () => {
    expect(shortGuardSnippet({ guardExpr: "(s.count > 2) and s.open" })).toBe("count > 2");
  });

  it("still reads the plain shapes", () => {
    expect(verdict("s.status == Open", { status: "Open" })).toBe("ok");
    expect(verdict("s.status != Open", { status: "Closed" })).toBe("ok");
    expect(verdict("s.count >= 2", { count: 2 })).toBe("ok");
    expect(verdict("s.open", { open: true })).toBe("ok");
    expect(verdict("not (s.open)", { open: false })).toBe("ok");
    expect(evaluateGuardClause("by == Role", {}, "Role", undefined).status).toBe("ok");
    expect(evaluateGuardClause("by == Role", {}, "Other", undefined).status).toBe("bad");
    expect(
      shortGuardSnippet({ guardExpr: "s.status == Open and s.count > 2" }, "status"),
    ).toBe("count > 2");
    expect(verdict("s.missing == x", {})).toBe("unknown");
  });
});
