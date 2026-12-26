import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  IDENTITY_AUTHORITY_CONTRACT_VERSION,
  orderIdentityDeliveryClaims,
  PrincipalService,
  type IdentityClaim,
  type IdentityCluster,
} from "../src/types/identity.vibe"
import type { UUID } from "../src/types/primitives.vibe"

const AGENT_A = "11111111-1111-4111-8111-111111111111" as UUID
const AGENT_B = "22222222-2222-4222-8222-222222222222" as UUID
const PRINCIPAL_1 = "33333333-3333-4333-8333-333333333333" as UUID
const ACCOUNT_1 = "44444444-4444-4444-8444-444444444444" as UUID

function makeClaim(overrides: Partial<IdentityClaim> = {}): IdentityClaim {
  return {
    contractVersion: IDENTITY_AUTHORITY_CONTRACT_VERSION,
    id: "55555555-5555-4555-8555-555555555555" as UUID,
    agentId: AGENT_A,
    principalEntityId: PRINCIPAL_1,
    namespace: "chat",
    connectorId: "telegram",
    connectorAccountId: ACCOUNT_1,
    externalSubjectId: "user-1",
    handle: "@alice",
    displayName: "Alice",
    verification: "verified",
    status: "active",
    confidence: 1,
    ownerBindingId: null,
    provenance: {},
    evidence: {},
    firstSeenAt: "2026-01-01T00:00:00Z",
    lastSeenAt: "2026-01-01T00:00:00Z",
    verifiedAt: "2026-01-01T00:00:00Z",
    revokedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  }
}

class TestPrincipalService extends PrincipalService {
  constructor(
    private readonly cluster: IdentityCluster | null,
    private readonly filterFn: (claims: readonly IdentityClaim[]) => readonly IdentityClaim[] = (c) => c,
  ) {
    super()
  }
  async stop(): Promise<void> {}
  async resolveCanonicalPrincipal(): Promise<never> { throw new Error("unused") }
  async resolveForDisplay(): Promise<never> { throw new Error("unused") }
  async resolveForDataAccess(): Promise<never> { throw new Error("unused") }
  async resolveClaim(): Promise<never> { throw new Error("unused") }
  async getCluster(): Promise<IdentityCluster | null> { return this.cluster }
  async resolveVerifiedDeliveryClaims(): Promise<readonly IdentityClaim[]> { return [] }
  protected async filterConnectorAccountEligibleClaims(_agentId: UUID, claims: readonly IdentityClaim[]): Promise<readonly IdentityClaim[]> {
    return this.filterFn(claims)
  }
  async evaluateOwnerBinding(): Promise<never> { throw new Error("unused") }
  async attestPersonLink(): Promise<never> { throw new Error("unused") }
  async verifyPersonLink(): Promise<never> { throw new Error("unused") }
  async proposeMerge(): Promise<never> { throw new Error("unused") }
  async confirmMerge(): Promise<never> { throw new Error("unused") }
  async commitMerge(): Promise<never> { throw new Error("unused") }
  async split(): Promise<never> { throw new Error("unused") }
  async getJournal(): Promise<never> { throw new Error("unused") }
  async listRedirects(): Promise<never> { throw new Error("unused") }
  async listJournal(): Promise<never> { throw new Error("unused") }
}

describe("identity delivery claim security hardening", () => {
  it.live("fails closed on blank connectorId filter, cross-agent clusters/claims, and non-null revokedAt", () =>
    Effect.promise(async () => {
      const valid = makeClaim()
      const revokedTimestamp = makeClaim({
        id: "66666666-6666-4666-8666-666666666666" as UUID,
        revokedAt: "2026-01-02T00:00:00Z",
      })
      const foreignAgentClaim = makeClaim({
        id: "77777777-7777-4777-8777-777777777777" as UUID,
        agentId: AGENT_B,
      })
      const cluster: IdentityCluster = {
        contractVersion: IDENTITY_AUTHORITY_CONTRACT_VERSION,
        agentId: AGENT_A,
        canonicalPrincipalId: PRINCIPAL_1,
        principalIds: [PRINCIPAL_1],
        claims: [valid, revokedTimestamp, foreignAgentClaim],
        generation: 3,
        readAt: "2026-01-03T00:00:00Z",
      }
      const svc = new TestPrincipalService(cluster)

      // Explicit blank connectorId must NOT drop the filter and leak other connectors
      const blankConnector = await svc.resolveIdentityDeliveryClaim({
        agentId: AGENT_A,
        principalId: PRINCIPAL_1,
        connectorId: "   ",
      })
      expect(blankConnector).toMatchObject({ decision: "no_claim", reason: "no_connector_claim" })

      // Cross-agent cluster is rejected
      const wrongAgent = await svc.resolveIdentityDeliveryClaim({
        agentId: AGENT_B,
        principalId: PRINCIPAL_1,
      })
      expect(wrongAgent).toMatchObject({ decision: "no_claim", reason: "principal_not_found" })

      // Revoked-timestamp and foreign-agent claims are filtered out, leaving only the valid claim
      const resolved = await svc.resolveIdentityDeliveryClaim({
        agentId: AGENT_A,
        principalId: PRINCIPAL_1,
        connectorAccountId: ACCOUNT_1.toUpperCase() as UUID,
      })
      expect(resolved).toMatchObject({ decision: "resolved", claim: valid })
    }),
  )

  it.live("deduplicates and allowlists filterEligible outputs and orders claims deterministically by tuple code units", () =>
    Effect.promise(async () => {
      const valid = makeClaim()
      const injected = makeClaim({
        id: "88888888-8888-4888-8888-888888888888" as UUID,
        verification: "unverified",
      })
      const cluster: IdentityCluster = {
        contractVersion: IDENTITY_AUTHORITY_CONTRACT_VERSION,
        agentId: AGENT_A,
        canonicalPrincipalId: PRINCIPAL_1,
        principalIds: [PRINCIPAL_1],
        claims: [valid],
        generation: 1,
        readAt: "2026-01-03T00:00:00Z",
      }
      const svc = new TestPrincipalService(cluster, () => [valid, valid, injected])
      const resolved = await svc.resolveIdentityDeliveryClaim({
        agentId: AGENT_A,
        principalId: PRINCIPAL_1,
      })
      expect(resolved).toMatchObject({ decision: "resolved", claim: valid })

      // Code-unit tuple comparison distinguishes fields even with embedded NUL bytes
      const c1 = makeClaim({ id: "99999999-9999-4999-8999-999999999991" as UUID, connectorId: "a", handle: "b\u0000c" })
      const c2 = makeClaim({ id: "99999999-9999-4999-8999-999999999992" as UUID, connectorId: "a\u0000b", handle: "c" })
      const ordered = orderIdentityDeliveryClaims([c2, c1])
      expect(ordered.map((c) => c.id)).toEqual([c1.id, c2.id])
    }),
  )
})
