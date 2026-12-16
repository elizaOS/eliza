import { afterEach, describe, expect, it, vi } from "vitest"
import { Effect } from "effect"
import { ElizaError } from "../src/errors.vibe"
import { logger } from "../src/logger.vibe"
import {
  _resetActionRolePolicyCacheForTests,
  getActionRolePolicyWarnings,
  resolveActionRolePolicyRoleOrThrow,
  warnOnUnmatchedActionRolePolicyKeysOrThrow,
} from "../src/runtime/action-role-policy.vibe"
import { processEnv } from "../src/utils/environment.vibe"

const ORIGINAL_POLICY = processEnv().ACTION_ROLE_POLICY

function setPolicy(raw: string | undefined): void {
  const env = processEnv()
  if (raw === undefined) {
    delete env.ACTION_ROLE_POLICY
  } else {
    env.ACTION_ROLE_POLICY = raw
  }
  _resetActionRolePolicyCacheForTests()
}

function runWarnings(actions: Parameters<typeof getActionRolePolicyWarnings>[0]) {
  return Effect.runSync(getActionRolePolicyWarnings(actions))
}

afterEach(() => {
  setPolicy(ORIGINAL_POLICY)
  vi.restoreAllMocks()
})

describe("action-role-policy fail-closed bounds", () => {
  it("detects loosening across roles, anyOf, allOf, noneOf exclusions, and canonicalizes role aliases", () => {
    setPolicy(
      JSON.stringify({
        "roles-only": "GUEST",
        "anyof-only": "MEMBER",
        "allof-strict": "ADMIN",
        "noneof-filtered": "MEMBER",
        "alias-min": "GUEST",
      }),
    )

    const warnings = runWarnings([
      {
        name: "roles-only",
        roleGate: { roles: ["ADMIN", "OWNER"] },
      },
      {
        name: "anyof-only",
        contextGate: { roleGate: { anyOf: ["ADMIN", "OWNER"] } },
      },
      {
        name: "allof-strict",
        roleGate: { minRole: "MEMBER", allOf: ["MEMBER", "OWNER"] },
      },
      {
        name: "noneof-filtered",
        roleGate: { roles: ["GUEST", "ADMIN"], noneOf: ["GUEST"] },
      },
      {
        name: "alias-min",
        roleGate: { minRole: " user " as unknown as "MEMBER" },
      },
    ])

    expect(warnings).toEqual([
      {
        type: "loosens",
        actionName: "roles-only",
        policyRole: "GUEST",
        declaredRole: "ADMIN",
      },
      {
        type: "loosens",
        actionName: "anyof-only",
        policyRole: "MEMBER",
        declaredRole: "ADMIN",
      },
      {
        type: "loosens",
        actionName: "allof-strict",
        policyRole: "ADMIN",
        declaredRole: "OWNER",
      },
      {
        type: "loosens",
        actionName: "noneof-filtered",
        policyRole: "MEMBER",
        declaredRole: "ADMIN",
      },
      {
        type: "loosens",
        actionName: "alias-min",
        policyRole: "GUEST",
        declaredRole: "MEMBER",
      },
    ])
  })

  it("keeps the strictest declared role when duplicate action names are registered", () => {
    setPolicy(JSON.stringify({ "delete-all": "MEMBER" }))

    const warnings = runWarnings([
      { name: "delete-all", roleGate: { minRole: "OWNER" } },
      { name: "delete-all" },
      { name: "delete-all", roleGate: { minRole: "GUEST" } },
    ])

    expect(warnings).toEqual([
      {
        type: "loosens",
        actionName: "delete-all",
        policyRole: "MEMBER",
        declaredRole: "OWNER",
      },
    ])
  })

  it("rejects empty/whitespace action keys and duplicate JSON policy keys (including unicode escapes)", () => {
    for (const raw of [
      '{"": "ADMIN"}',
      '{"   ": "OWNER"}',
      '{"delete-all": "OWNER", "delete-all": "GUEST"}',
      '{"delete-all": "OWNER", "\\u0064elete-all": "GUEST"}',
    ]) {
      setPolicy(raw)
      expect(() => resolveActionRolePolicyRoleOrThrow("delete-all")).toThrow(ElizaError)
      try {
        resolveActionRolePolicyRoleOrThrow("delete-all")
      } catch (error) {
        expect(error).toBeInstanceOf(ElizaError)
        expect((error as ElizaError).code).toBe("INVALID_ACTION_ROLE_POLICY")
      }
    }
  })

  it("handles malformed action / actions inputs fail-closed without throwing TypeError", () => {
    setPolicy(JSON.stringify({ "gated-action": "ADMIN" }))

    expect(resolveActionRolePolicyRoleOrThrow(null as unknown as string)).toBeUndefined()
    expect(resolveActionRolePolicyRoleOrThrow(undefined as unknown as string)).toBeUndefined()
    expect(resolveActionRolePolicyRoleOrThrow({ name: 123 } as unknown as { name: string })).toBeUndefined()

    // Invalid ACTION_ROLE_POLICY must still fail closed even when action input is malformed.
    setPolicy("{not-json")
    expect(() => resolveActionRolePolicyRoleOrThrow(null as unknown as string)).toThrow(ElizaError)

    setPolicy(JSON.stringify({ "gated-action": "MEMBER", "missing-action": "ADMIN" }))
    const warnings = runWarnings([
      null as unknown as { name: string },
      { name: 42 } as unknown as { name: string },
      { name: "gated-action", roleGate: { minRole: "OWNER" } },
    ])
    expect(warnings).toEqual([
      {
        type: "loosens",
        actionName: "gated-action",
        policyRole: "MEMBER",
        declaredRole: "OWNER",
      },
      {
        type: "unmatched",
        actionName: "missing-action",
        policyRole: "ADMIN",
      },
    ])

    const nonArrayWarnings = runWarnings(null as unknown as readonly { name: string }[])
    expect(nonArrayWarnings).toEqual([
      { type: "unmatched", actionName: "gated-action", policyRole: "MEMBER" },
      { type: "unmatched", actionName: "missing-action", policyRole: "ADMIN" },
    ])
  })

  it("sanitizes control characters in unmatched-key logs and isolates logger.warn failures", () => {
    const rawKey = "evil-action\n[FAKE] allowed=true\r\u0007"
    setPolicy(JSON.stringify({ [rawKey]: "OWNER" }))

    const logged: string[] = []
    vi.spyOn(logger, "warn").mockImplementation((...args: unknown[]) => {
      logged.push(args.map((arg) => String(arg)).join(" "))
    })

    const unmatched = warnOnUnmatchedActionRolePolicyKeysOrThrow([])
    expect(unmatched).toEqual([rawKey])
    expect(logged).toHaveLength(1)
    expect(logged[0]).not.toMatch(/[\r\n\u0000-\u001f\u007f-\u009f]/)

    vi.spyOn(logger, "warn").mockImplementation(() => {
      throw new Error("logger sink crashed")
    })
    expect(warnOnUnmatchedActionRolePolicyKeysOrThrow([])).toEqual([rawKey])
  })
})
