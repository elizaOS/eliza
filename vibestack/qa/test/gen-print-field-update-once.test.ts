import { expect, test } from "vitest"
import { printer } from "../../gen/print.ts"

test("a field updated twice is printed once, with its last update", () => {
  const rec = { kind: "rec", fields: [{ fieldName: "x", fieldType: { kind: "int" } }, { fieldName: "y", fieldType: { kind: "int" } }] }
  const types = {
    resolve: (t: any) => t, named: () => undefined, fields: (t: any) => t.fields,
    isWideInt: () => false, isScalar: () => true, tagged: () => false,
    ownerOf: () => ({ type: rec }), tsType: () => "unknown", typeName: () => "Rec",
    isSecret: () => false, holdsSet: () => false, storedKey: (_t: any, k: string) => k,
    mapKeyTsType: () => "unknown", keyOf: (t: any) => t.arg, setElem: (t: any) => t.elem,
  }
  const scope = {
    types, inferred: () => rec, importedConstantType: () => undefined,
    ref: (name: string) => name, helper: (name: string) => name, bind: (name: string) => name,
    variants: new Set(), definitions: new Set(), simulatorOnly: new Set(), proof: false,
  }
  const field = (value: string) => ({ kind: "str", value })
  const int = (value: number) => ({ kind: "int", value })
  const withField = (base: any, name: string, value: number) => ({ kind: "app", opcode: "with", args: [base, field(name), int(value)] })
  const expr = withField(withField(withField({ kind: "name", name: "base" }, "x", 1), "y", 2), "x", 3)
  expect(printer(scope as never).ex(expr as never)).toBe("{ ...base, y: 2, x: 3 }")
})
