import { describe, expect, it } from "@effect/vitest";
import { signatureOf } from "../../units.ts";

const decl = { id: 1, kind: "def", name: "f" };
const output = (types: unknown, effects: unknown) => ({ modules: [{ name: "m", declarations: [decl] }], types, effects });

describe("signatureOf missing type or effect", () => {
  it("is undefined when Quint's output lacks the effects", () => {
    expect(signatureOf(output({ 1: { type: { kind: "int" } } }, {}), "m")).toBeUndefined();
    expect(signatureOf(output({}, {}), "m")).toBeUndefined();
  });

  it("still signs a declaration Quint typed and effected", () => {
    const signed = signatureOf(output({ 1: { type: { kind: "int" } } }, { 1: { effect: { kind: "pure" } } }), "m");
    expect(typeof signed).toBe("string");
  });
});
