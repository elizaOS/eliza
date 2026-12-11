# Discord group coordination and account policy

## Story: Coordinate multi-bot speaker leases and token-bound account disable policy

> As a Discord operator running multiple bots, I want a single speaker lease per reply slot with bounded reclaim generations, reply-budget suppression against bot-to-bot loops, and disconnect policies tied to the disconnected token fingerprint.

### Speaker leases allow one active holder per slot and bound bot reply chains

An idle slot can be claimed by a contender within the generation limit (`MAX_LEASE_GENERATIONS = 64`) and bot reply budget. Only the active holder can renew or release a lease. If a lease expires, a contender can reclaim it (advancing the generation) or a sweep can clear it back to idle while recording the swept count. A fresh human message resets the bot reply count for the channel.

```quint
type LeaseStatus = LeaseIdle | LeaseHeld | LeaseExpired

type CoordinationSlot = {
  status: LeaseStatus,
  holder: str,
  generation: int,
  botRepliesSinceHuman: int,
  botReplyBudget: int,
  sweptCount: int
}

pure val MAX_LEASE_GENERATIONS = 64

pure val initial: CoordinationSlot = {
  status: LeaseIdle,
  holder: "",
  generation: 0,
  botRepliesSinceHuman: 0,
  botReplyBudget: 1,
  sweptCount: 0
}

pure val contenderValues = Set("bot-a", "bot-b", "")

pure def canClaimLease(s: CoordinationSlot, contender: str): bool =
  s.status == LeaseIdle and contender != "" and s.generation < MAX_LEASE_GENERATIONS and s.botRepliesSinceHuman < s.botReplyBudget

pure def claimLease(s: CoordinationSlot, contender: str): CoordinationSlot =
  {
    ...s,
    status: LeaseHeld,
    holder: contender,
    generation: s.generation + 1
  }

pure def canRenewLease(s: CoordinationSlot, contender: str): bool =
  s.status == LeaseHeld and s.holder == contender

pure def renewLease(s: CoordinationSlot, contender: str): CoordinationSlot =
  s

pure def canReleaseLease(s: CoordinationSlot, contender: str): bool =
  s.status == LeaseHeld and s.holder == contender

pure def releaseLease(s: CoordinationSlot, contender: str): CoordinationSlot =
  {
    ...s,
    status: LeaseIdle,
    holder: "",
    botRepliesSinceHuman: s.botRepliesSinceHuman + 1
  }

pure def canExpireLease(s: CoordinationSlot): bool =
  s.status == LeaseHeld

pure def expireLease(s: CoordinationSlot): CoordinationSlot =
  { ...s, status: LeaseExpired }

pure def canReclaimLease(s: CoordinationSlot, contender: str): bool =
  s.status == LeaseExpired and contender != "" and s.generation < MAX_LEASE_GENERATIONS

pure def reclaimLease(s: CoordinationSlot, contender: str): CoordinationSlot =
  {
    ...s,
    status: LeaseHeld,
    holder: contender,
    generation: s.generation + 1
  }

pure def canSweepExpired(s: CoordinationSlot): bool =
  s.status == LeaseExpired

pure def sweepExpired(s: CoordinationSlot): CoordinationSlot =
  {
    ...s,
    status: LeaseIdle,
    holder: "",
    sweptCount: s.sweptCount + 1
  }

pure def canRecordHumanEdge(s: CoordinationSlot): bool =
  s.botRepliesSinceHuman > 0

pure def recordHumanEdge(s: CoordinationSlot): CoordinationSlot =
  { ...s, botRepliesSinceHuman: 0 }

pure def alwaysLeaseHolderConsistent(s: CoordinationSlot): bool =
  (s.status == LeaseIdle implies s.holder == "") and (s.status != LeaseIdle implies s.holder != "")

pure def alwaysGenerationBounded(s: CoordinationSlot): bool =
  s.generation >= 0 and s.generation <= MAX_LEASE_GENERATIONS and s.botRepliesSinceHuman >= 0 and s.botReplyBudget > 0 and s.sweptCount >= 0

pure def stepHeldLeaseNeverStolen(before: CoordinationSlot, after: CoordinationSlot): bool =
  before.status == LeaseHeld and after.status == LeaseHeld implies after.holder == before.holder

pure def sometimesLeaseReclaimedAndSwept(s: CoordinationSlot): bool =
  s.sweptCount > 0 and s.generation >= 2 and s.status == LeaseIdle

pure val eval_witness_sometimesLeaseReclaimedAndSwept = (
  ("claimLease", "bot-a"),
  ("renewLease", "bot-a"),
  "expireLease",
  ("reclaimLease", "bot-b"),
  ("releaseLease", "bot-b"),
  "recordHumanEdge",
  ("claimLease", "bot-a"),
  "expireLease",
  "sweepExpired"
)
```

### Disconnecting an account disables only the fingerprinted token

Recording a disabled policy stores the non-reversible fingerprint of the disconnected token. The account stays disabled while that token remains configured, and automatically resumes when a different replacement token is configured.

```quint
pure def accountDisabledByTokenPolicy(policyPresent: bool, disabledFingerprint: str, currentFingerprint: str): bool =
  policyPresent and disabledFingerprint == currentFingerprint

pure def lawTokenRotationReenablesAccount(disabledFingerprint: str, currentFingerprint: str): bool =
  disabledFingerprint != currentFingerprint implies not(accountDisabledByTokenPolicy(true, disabledFingerprint, currentFingerprint))
```

### Discord delivery guard evaluator summarizes turn hygiene

`DISCORD_DELIVERY_GUARD` evaluates post-turn Discord delivery hygiene by recording swept expired speaker leases, pending turn count, and service health.

```quint
import agent.* from "../kinds/agent"
type DiscordDeliveryGuardInput = AuditDiscordDelivery({ sweptLeases: int, pendingTurns: int, healthy: bool })
pure val discordDeliveryGuard: Evaluator = { name: "DISCORD_DELIVERY_GUARD", machine: reflected, effects: [] }
```
