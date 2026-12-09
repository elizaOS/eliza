# Discord guild management and owner pairing

## Story: Enforce fail-closed guild management gates and rate-limited owner pairing

> As a Discord server administrator, I want every structural write gated by explicit configuration, Administrator permissions permanently rejected, templates bounded, and `/eliza-pair` rate limited and fail-closed.

### Structural guild writes fail closed and Administrator permission is never granted

Read-only template listing is always allowed. Every mutating guild operation requires its matching configuration gate to be enabled, a non-empty audit reason, and never grants the `Administrator` permission.

```quint
type GuildGateKind = GateReadOnly | GateChannels | GateRoles | GatePermissions | GateInvites | GateModeration | GateTemplates

type GuildGateConfig = {
  channels: bool,
  roles: bool,
  permissions: bool,
  invites: bool,
  moderation: bool,
  templates: bool
}

pure val gatesValues = Set(
  { channels: false, roles: false, permissions: false, invites: false, moderation: false, templates: false },
  { channels: true, roles: false, permissions: false, invites: false, moderation: false, templates: false },
  { channels: true, roles: true, permissions: true, invites: true, moderation: true, templates: true }
)

pure def gateEnabledFor(gates: GuildGateConfig, kind: GuildGateKind): bool =
  match kind {
    | GateReadOnly => true
    | GateChannels => gates.channels
    | GateRoles => gates.roles
    | GatePermissions => gates.permissions
    | GateInvites => gates.invites
    | GateModeration => gates.moderation
    | GateTemplates => gates.templates
  }

pure def guildOperationAdmitted(gates: GuildGateConfig, kind: GuildGateKind, requestsAdminPerm: bool, hasAuditReason: bool): bool =
  gateEnabledFor(gates, kind) and not(requestsAdminPerm) and (kind == GateReadOnly or hasAuditReason)

pure def lawAdminPermissionAlwaysRejected(gates: GuildGateConfig, kind: GuildGateKind, hasAuditReason: bool): bool =
  not(guildOperationAdmitted(gates, kind, true, hasAuditReason))

pure def lawClosedGatesBlockMutations(kind: GuildGateKind, hasAuditReason: bool): bool =
  kind != GateReadOnly implies not(guildOperationAdmitted({ channels: false, roles: false, permissions: false, invites: false, moderation: false, templates: false }, kind, false, hasAuditReason))
```

### Guild templates obey strict size bounds

A guild template can create at most 25 roles, 15 categories, and 50 channels so template reconciliation stays bounded and predictable.

```quint
pure val MAX_TEMPLATE_ROLES = 25
pure val MAX_TEMPLATE_CATEGORIES = 15
pure val MAX_TEMPLATE_CHANNELS = 50

pure def templateWithinLimits(roleCount: int, categoryCount: int, channelCount: int): bool =
  roleCount >= 0 and roleCount <= MAX_TEMPLATE_ROLES and
  categoryCount >= 0 and categoryCount <= MAX_TEMPLATE_CATEGORIES and
  channelCount >= 0 and channelCount <= MAX_TEMPLATE_CHANNELS

pure def lawOversizedTemplateRejected(roleCount: int, categoryCount: int, channelCount: int): bool =
  (roleCount > MAX_TEMPLATE_ROLES or categoryCount > MAX_TEMPLATE_CATEGORIES or channelCount > MAX_TEMPLATE_CHANNELS) implies not(templateWithinLimits(roleCount, categoryCount, channelCount))
```

### Owner pairing is rate limited and fails closed without a backend verifier

Each user is allowed at most 5 pairing attempts in the active rate-limit window. Pairing succeeds only when the backend verifier is available, the rate limit has not been reached, and the submitted code is valid. Window expiry resets the attempt counter.

```quint
type PairingGateState = {
  verifierReady: bool,
  attemptsInWindow: int,
  maxAttempts: int,
  pairedCount: int,
  rejectedCount: int
}

pure val initial: PairingGateState = {
  verifierReady: false,
  attemptsInWindow: 0,
  maxAttempts: 5,
  pairedCount: 0,
  rejectedCount: 0
}

pure def canSetVerifierReady(s: PairingGateState, ready: bool): bool =
  s.verifierReady != ready

pure def setVerifierReady(s: PairingGateState, ready: bool): PairingGateState =
  { ...s, verifierReady: ready }

pure def canAttemptPair(s: PairingGateState, codeValid: bool): bool =
  s.attemptsInWindow < s.maxAttempts

pure def attemptPair(s: PairingGateState, codeValid: bool): PairingGateState =
  if (s.verifierReady and codeValid) {
    ...s,
    attemptsInWindow: s.attemptsInWindow + 1,
    pairedCount: s.pairedCount + 1
  } else {
    ...s,
    attemptsInWindow: s.attemptsInWindow + 1,
    rejectedCount: s.rejectedCount + 1
  }

pure def canResetPairWindow(s: PairingGateState): bool =
  s.attemptsInWindow > 0

pure def resetPairWindow(s: PairingGateState): PairingGateState =
  { ...s, attemptsInWindow: 0 }

pure def alwaysAttemptsWithinWindowLimit(s: PairingGateState): bool =
  s.maxAttempts > 0 and s.attemptsInWindow >= 0 and s.attemptsInWindow <= s.maxAttempts and s.pairedCount >= 0 and s.rejectedCount >= 0

pure def stepUnavailableVerifierNeverPairs(before: PairingGateState, after: PairingGateState): bool =
  not(before.verifierReady) implies after.pairedCount == before.pairedCount

pure def stepRateLimitBlocksExtraAttempts(before: PairingGateState, after: PairingGateState): bool =
  before.attemptsInWindow >= before.maxAttempts implies (after.pairedCount == before.pairedCount and after.rejectedCount == before.rejectedCount)

pure def sometimesPairedAfterWindowReset(s: PairingGateState): bool =
  s.pairedCount > 0 and s.rejectedCount > 0 and s.attemptsInWindow == 0

pure val eval_witness_sometimesPairedAfterWindowReset = (
  ("attemptPair", true),
  ("setVerifierReady", true),
  ("attemptPair", true),
  "resetPairWindow"
)
```

### Discord setup action declares its owner role, contexts, and inputs

`DISCORD_SETUP` is restricted to the owner in admin, connectors, and settings contexts and covers status, owner pairing, credential preset listing, and invite URL generation.

```quint
import agent.* from "../kinds/agent"
import actionInput as I from "../core/actionInput"
type DiscordSetupInput =
  | Status
  | Pair({ userId: str, code: str })
  | ListPresets({ preset: I::MaybeText })
  | InviteUrls({ applicationId: I::MaybeText })
pure val discordSetup: Action = { name: "DISCORD_SETUP", contexts: Set(C::Admin, C::Connectors, C::Settings), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
```
