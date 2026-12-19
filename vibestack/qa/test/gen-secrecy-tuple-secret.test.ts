import { expect, test } from "vitest"
import { sealedSig } from "../../gen/secrecy.ts"

test("a secret held in a tuple is seen in the signature as written", () => {
  const tup = (...elems: unknown[]) => ({ kind: "tup", fields: { fields: elems.map((fieldType) => ({ fieldType })) } })
  const written = tup({ kind: "const", name: "SecretToken" }, { kind: "int" })
  const inferred = tup({ kind: "str" }, { kind: "int" })
  const types = {
    isSecret: (t: any) => t?.kind === "const" && /^Secret[A-Z]/.test(t.name),
    resolve: (t: any) => t,
    fields: (t: any) => t.fields.fields,
    payload: () => undefined,
  }
  const def = { expr: { params: [{ typeAnnotation: written }] }, typeAnnotation: { res: { kind: "bool" } } }
  const sig = () => ({ params: [{ name: "x", type: inferred }], result: { kind: "bool" } })
  expect(sealedSig(def as never, sig as never, types as never).params[0]?.type).toEqual(written)
})
