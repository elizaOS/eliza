import { describe, expect, it } from "vitest";
import {
  filterByContextGate,
  filterProvidersByContextGate,
} from "../src/runtime/context-gates.vibe";

describe("context-gates dual roleGate composition", () => {
  it("enforces both item.roleGate and item.contextGate.roleGate in filterByContextGate", () => {
    const items = [
      {
        id: "owner-wallet",
        roleGate: { minRole: "OWNER" as const },
        contextGate: {
          contexts: ["wallet" as never],
          roleGate: { noneOf: ["GUEST" as const] },
        },
      },
      {
        id: "no-admin",
        roleGate: { noneOf: ["ADMIN" as const] },
        contextGate: {
          contexts: ["wallet" as never],
          roleGate: { minRole: "USER" as const },
        },
      },
    ];

    expect(filterByContextGate(items, ["wallet" as never], ["USER"]).map((x) => x.id)).toEqual(["no-admin"]);
    expect(filterByContextGate(items, ["wallet" as never], ["ADMIN"]).map((x) => x.id)).toEqual([]);
    expect(filterByContextGate(items, ["wallet" as never], ["OWNER"]).map((x) => x.id)).toEqual([
      "owner-wallet",
      "no-admin",
    ]);
  });

  it("enforces both provider.roleGate and provider.contextGate.roleGate in filterProvidersByContextGate", () => {
    const providers = [
      {
        name: "VAULT_PROVIDER",
        roleGate: { minRole: "OWNER" as const },
        contextGate: {
          anyOf: ["wallet" as never],
          roleGate: { minRole: "USER" as const },
        },
      },
    ];

    expect(filterProvidersByContextGate(providers, ["wallet" as never], ["USER"])).toEqual([]);
    expect(filterProvidersByContextGate(providers, ["wallet" as never], ["OWNER"]).map((p) => p.name)).toEqual([
      "VAULT_PROVIDER",
    ]);
  });
});
