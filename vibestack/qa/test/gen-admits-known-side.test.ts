import { expect, test } from "vitest"
import { admission } from "../../gen/admits.ts"

test("a guard condition its known side settles is decided past an unread side", () => {
  const name = (n: string) => ({ kind: "name", name: n })
  const app = (opcode: string, args: unknown[]) => ({ kind: "app", opcode, args })
  const guard = {
    name: "canPay",
    expr: { kind: "lambda", params: [{ name: "by" }], expr: app("and", [app("mystery", [name("by")]), app("eq", [name("by"), name("Admin")])]) },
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
  // Guest is refused by the known side alone; Admin stays admitted but not exact, the unread side may still refuse.
  expect(table?.steps).toEqual([{ name: "pay", admitted: ["Admin"], exact: false }])
})
