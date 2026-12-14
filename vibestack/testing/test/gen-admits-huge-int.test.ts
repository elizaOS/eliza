import { describe, expect, it } from "vitest";
import { admission } from "../../gen/admits.ts";

describe("admission", () => {
  it("reads no guard integer past exact counting", () => {
    const types = {
      resolve: (t: unknown) => t,
      fields: () => [{ fieldName: "Admin" }, { fieldName: "Guest" }],
      tagged: () => false,
    };
    const guard = {
      name: "canGo",
      expr: {
        params: [{ name: "by" }],
        expr: {
          kind: "app", opcode: "implies",
          args: [
            { kind: "app", opcode: "eq", args: [{ kind: "name", name: "by" }, { kind: "name", name: "Guest" }] },
            { kind: "app", opcode: "eq", args: [{ kind: "int", value: "9007199254740993" }, { kind: "int", value: "9007199254740992" }] },
          ],
        },
      },
    };
    const table = admission(
      [{ name: "go", params: [], guard: "canGo", guardParams: ["by"], emits: false }],
      { kind: "sum" }, [guard], [], new Set(["Admin", "Guest"]), types as never,
    );
    expect(table?.steps[0].exact).toBe(false);
  });
});
