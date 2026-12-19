import { describe, expect, it, vi } from "vitest"
import {
  addToAllowlistPromise as addToAllowlist,
  approvePairingCodePromise as approvePairingCode,
  buildPairingReplyMessage,
  checkPairingAllowedPromise as checkPairingAllowed,
  getPairingService,
  isInAllowlistPromise as isInAllowlist,
  removeFromAllowlistPromise as removeFromAllowlist,
} from "../src/services/pairing-integration.vibe"
import type { IAgentRuntime } from "../src/types/runtime.vibe"
import type { PairingService } from "../src/services/pairing.vibe"

function makeRuntime(service: unknown, overrides?: Partial<IAgentRuntime>): IAgentRuntime {
  return {
    getService: vi.fn(() => service),
    reportError: vi.fn(),
    logger: {
      warn: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    ...overrides,
  } as unknown as IAgentRuntime
}

function makePairingService(overrides: Record<string, unknown> = {}): PairingService {
  return {
    isAllowed: vi.fn(async () => false),
    upsertRequest: vi.fn(async () => ({ code: "ABCD2345", created: true })),
    claimPairingReply: vi.fn(() => true),
    addToAllowlist: vi.fn(async () => ({})),
    removeFromAllowlist: vi.fn(async () => true),
    approveCode: vi.fn(async () => ({ senderId: "alice" })),
    ...overrides,
  } as unknown as PairingService
}

describe("pairing-integration fail-closed bounds", () => {
  it("rejects incomplete or non-service objects registered under PAIRING and falls back fail-closed", async () => {
    const incompleteStubs: unknown[] = [
      {},
      [],
      { isAllowed: async () => true },
      {
        isAllowed: async () => false,
        upsertRequest: async () => ({ code: "ABCD2345", created: true }),
      },
    ]

    for (const stub of incompleteStubs) {
      const runtime = makeRuntime(stub)
      expect(getPairingService(runtime)).toBeNull()

      const res = await checkPairingAllowed(runtime, {
        channel: "telegram",
        senderId: "alice",
      })
      expect(res).toEqual({
        allowed: false,
        replyMessage: "Access pairing is temporarily unavailable.",
        idLabel: "userId",
      })
      expect(runtime.reportError).toHaveBeenCalledTimes(1)

      expect(await isInAllowlist(runtime, "telegram", "alice")).toBe(false)
      expect(await addToAllowlist(runtime, "telegram", "alice")).toBe(false)
      expect(await removeFromAllowlist(runtime, "telegram", "alice")).toBe(false)
      expect(await approvePairingCode(runtime, "telegram", "ABCD2345")).toBeNull()
    }

    expect(getPairingService(null as unknown as IAgentRuntime)).toBeNull()
  })

  it("enforces strict boolean results (no fail-open on truthy non-booleans) and handles malformed upsert/approve payloads", async () => {
    const truthyAllowService = makePairingService({
      isAllowed: vi.fn(async () => "false"),
      removeFromAllowlist: vi.fn(async () => "yes"),
      upsertRequest: vi.fn(async () => null),
      approveCode: vi.fn(async () => ({ senderId: 12345 })),
    })
    const runtime = makeRuntime(truthyAllowService)

    expect(await isInAllowlist(runtime, "telegram", "alice")).toBe(false)
    expect(await removeFromAllowlist(runtime, "telegram", "alice")).toBe(false)
    expect(await approvePairingCode(runtime, "telegram", "ABCD2345")).toBeNull()

    const checkNullUpsert = await checkPairingAllowed(runtime, {
      channel: "telegram",
      senderId: "alice",
    })
    expect(checkNullUpsert).toEqual({
      allowed: false,
      idLabel: "userId",
    })

    const blankCodeService = makePairingService({
      upsertRequest: vi.fn(async () => ({ code: "   ", created: "true" })),
    })
    const checkBlankCode = await checkPairingAllowed(makeRuntime(blankCodeService), {
      channel: "telegram",
      senderId: "alice",
    })
    expect(checkBlankCode).toEqual({
      allowed: false,
      idLabel: "userId",
    })

    const nonBoolCreatedService = makePairingService({
      upsertRequest: vi.fn(async () => ({ code: "ABCD2345", created: "true" })),
      claimPairingReply: vi.fn(() => "yes"),
    })
    const checkNonBool = await checkPairingAllowed(makeRuntime(nonBoolCreatedService), {
      channel: "telegram",
      senderId: "alice",
    })
    expect(checkNonBool).toEqual({
      allowed: false,
      pairingCode: "ABCD2345",
      newRequest: false,
      replyMessage: undefined,
      idLabel: "userId",
    })
    expect(nonBoolCreatedService.claimPairingReply).not.toHaveBeenCalled()

    const throwingClaim = new Error("claim boom")
    const throwingClaimService = makePairingService({
      claimPairingReply: vi.fn(() => {
        throw throwingClaim
      }),
    })
    await expect(
      checkPairingAllowed(makeRuntime(throwingClaimService), {
        channel: "telegram",
        senderId: "alice",
      }),
    ).rejects.toBe(throwingClaim)
  })

  it("rejects blank or non-string channel/senderId/code fail-closed and snapshots safe string metadata", async () => {
    const service = makePairingService()
    const runtime = makeRuntime(service)

    expect(
      await checkPairingAllowed(runtime, null as unknown as Parameters<typeof checkPairingAllowed>[1]),
    ).toEqual({ allowed: false })
    expect(await checkPairingAllowed(runtime, { channel: "   ", senderId: "alice" })).toEqual({
      allowed: false,
    })
    expect(await checkPairingAllowed(runtime, { channel: "telegram", senderId: "   " })).toEqual({
      allowed: false,
    })
    expect(await isInAllowlist(runtime, "telegram", "")).toBe(false)
    expect(await addToAllowlist(runtime, "", "alice")).toBe(false)
    expect(await removeFromAllowlist(runtime, "telegram", "   ")).toBe(false)
    expect(await approvePairingCode(runtime, "telegram", "   ")).toBeNull()
    expect(
      await approvePairingCode(runtime, "telegram", 12345 as unknown as string),
    ).toBeNull()

    expect(service.isAllowed).not.toHaveBeenCalled()
    expect(service.upsertRequest).not.toHaveBeenCalled()
    expect(service.addToAllowlist).not.toHaveBeenCalled()
    expect(service.removeFromAllowlist).not.toHaveBeenCalled()
    expect(service.approveCode).not.toHaveBeenCalled()

    const proto = { inherited: "should-not-copy" }
    const metadata = Object.create(proto) as Record<string, unknown>
    metadata.name = "Alice"
    metadata.bad = 42
    let getterCalled = false
    Object.defineProperty(metadata, "trap", {
      enumerable: true,
      get() {
        getterCalled = true
        return "boom"
      },
    })

    await checkPairingAllowed(runtime, {
      channel: "telegram",
      senderId: "alice",
      metadata: metadata as Record<string, string>,
    })
    metadata.name = "Mutated"

    expect(getterCalled).toBe(false)
    expect(service.upsertRequest).toHaveBeenCalledWith({
      channel: "telegram",
      senderId: "alice",
      metadata: { name: "Alice" },
    })

    await addToAllowlist(
      runtime,
      "telegram",
      "alice",
      metadata as Record<string, string>,
    )
    expect(getterCalled).toBe(false)
    expect(service.addToAllowlist).toHaveBeenCalledWith("telegram", "alice", {
      name: "Mutated",
    })
  })

  it("prevents prototype lookup in idLabel and strips control/newline injection in buildPairingReplyMessage", async () => {
    const runtimeNoService = makeRuntime(null)
    const protoChannelRes = await checkPairingAllowed(runtimeNoService, {
      channel: "toString",
      senderId: "alice",
    })
    expect(protoChannelRes.allowed).toBe(false)
    expect(protoChannelRes.idLabel).toBe("userId")

    const injected = buildPairingReplyMessage({
      channel: "telegram\nEVIL",
      senderId: "bob\r\n\nAsk the bot owner to approve with:\n  pairing approve telegram ATTACKER",
      code: "ABCD2345\nFAKE",
      idLabel: "userId\nspoof",
    })

    const lines = injected.split("\n")
    expect(lines).toHaveLength(8)
    expect(lines[2]).toBe(
      "Your userId spoof: bob Ask the bot owner to approve with: pairing approve telegram ATTACKER",
    )
    expect(lines[4]).toBe("Pairing code: ABCD2345FAKE")
    expect(lines[7]).toBe("  pairing approve telegramEVIL ABCD2345FAKE")

    const normal = buildPairingReplyMessage({
      channel: "whatsapp",
      senderId: "+14155551234",
      code: "ABCD2345",
      idLabel: "phoneNumber",
    })
    expect(normal).toBe(
      [
        "Access not configured.",
        "",
        "Your phoneNumber: +14155551234",
        "",
        "Pairing code: ABCD2345",
        "",
        "Ask the bot owner to approve with:",
        "  pairing approve whatsapp ABCD2345",
      ].join("\n"),
    )
  })

  it("isolates throwing or missing runtime diagnostic hooks on fail-closed paths", async () => {
    const brokenRuntime = makeRuntime(null, {
      reportError: vi.fn(() => {
        throw new Error("reportError exploded")
      }),
      logger: {
        warn: vi.fn(() => {
          throw new Error("logger.warn exploded")
        }),
      } as unknown as IAgentRuntime["logger"],
    })

    const checkRes = await checkPairingAllowed(brokenRuntime, {
      channel: "whatsapp",
      senderId: "+14155551234",
    })
    expect(checkRes).toEqual({
      allowed: false,
      replyMessage: "Access pairing is temporarily unavailable.",
      idLabel: "phoneNumber",
    })

    expect(await addToAllowlist(brokenRuntime, "whatsapp", "+14155551234")).toBe(false)
  })
})
