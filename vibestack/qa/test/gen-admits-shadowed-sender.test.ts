import { expect, test } from "vitest"
import { admission } from "../../gen/admits.ts"

test("a lambda parameter named like the sender does not read the sender", () => {
  const name = (n: string) => ({ kind: "name", name: n })
  const app = (opcode: string, args: unknown[]) => ({ kind: "app", opcode, args })
  const guard = {
    name: "canPay",
    expr: {
      kind: "lambda",
      params: [{ name: "by" }],
      expr: app("and", [
        app("eq", [name("by"), name("Admin")]),
        // `by` here is the lambda's own parameter, not the sender: this conjunct
        // says nothing about who sent the event and must not make the table inexact.
        app("exists", [name("staff"), { kind: "lambda", params: [{ name: "by" }], expr: app("eq", [name("by"), name("Admin")]) }]),
      ]),
    },
  }
  const types = {
    resolve: (t: any) => (t.kind === "const" ? { kind: "sum" } : t),
    fields: () => [{ fieldName: "Admin" }, { fieldName: "Guest" }],
    tagged: () => false,
  }
  const table = admission(
    [{ name: "pay", guard: "canPay", guardParams: ["by"] }] as never,
    { kind: "const", name: "Role" } as never,
    [guard] as never,
    [],
    new Set(["Admin", "Guest"]),
    types as never,
  )
  expect(table?.steps).toEqual([{ name: "pay", admitted: ["Admin"], exact: true }])
})
