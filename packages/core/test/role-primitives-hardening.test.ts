import { describe, expect, test } from "vitest"
import {
  CANONICAL_ROLE_RANK,
  hasAtLeastRole,
  ROLE_RANK,
  satisfiesRoleGate,
  type RoleGate,
  type RoleGateRole,
} from "../src/access-control/role-primitives.vibe"

describe("role-primitives hardening", () => {
  test("ROLE_RANK and CANONICAL_ROLE_RANK are frozen against runtime tampering", () => {
    expect(Object.isFrozen(ROLE_RANK)).toBe(true)
    expect(Object.isFrozen(CANONICAL_ROLE_RANK)).toBe(true)
    expect(() => {
      ;(ROLE_RANK as Record<string, number>).GUEST = 999
    }).toThrow(TypeError)
    expect(() => {
      ;(CANONICAL_ROLE_RANK as Record<string, number>).OWNER = 0
    }).toThrow(TypeError)
  })

  test("hasAtLeastRole fails closed on non-string role without throwing", () => {
    expect(() => hasAtLeastRole(123 as unknown as string, "ADMIN")).not.toThrow()
    expect(hasAtLeastRole(123 as unknown as string, "ADMIN")).toBe(false)
    expect(hasAtLeastRole({} as unknown as string, "USER")).toBe(false)
    expect(hasAtLeastRole("OWNER", "ADMIN")).toBe(true)
  })

  test("satisfiesRoleGate fails closed on sparse allOf arrays and non-string userRoles", () => {
    // Sparse array in allOf must not bypass via Array.prototype.every skipping holes
    const sparseAllOf = new Array<RoleGateRole>(1)
    expect(satisfiesRoleGate(["GUEST"], { allOf: sparseAllOf })).toBe(false)

    // Non-string / undefined entries in userRoles must not coerce to "UNDEFINED" -> NONE and satisfy anyOf: ["NONE"]
    expect(
      satisfiesRoleGate(
        [undefined as unknown as RoleGateRole, null as unknown as RoleGateRole, 42 as unknown as RoleGateRole],
        { anyOf: ["NONE"] },
      ),
    ).toBe(false)

    // Non-iterable userRoles must not throw
    expect(() => satisfiesRoleGate(123 as unknown as RoleGateRole[], { minRole: "ADMIN" })).not.toThrow()
    expect(satisfiesRoleGate(123 as unknown as RoleGateRole[], { minRole: "ADMIN" })).toBe(false)

    // Sparse roles/anyOf must not throw or allow access
    const sparseAny = new Array<RoleGateRole>(2)
    const gate: RoleGate = { anyOf: sparseAny }
    expect(satisfiesRoleGate(["OWNER"], gate)).toBe(false)

    // Valid gate behavior preserved
    expect(satisfiesRoleGate(["ADMIN"], { minRole: "MEMBER", noneOf: ["GUEST"], allOf: ["ADMIN"] })).toBe(true)
  })
})
