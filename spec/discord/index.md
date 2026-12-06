# Discord

Discord connects account-scoped bot and managed transports to text channels, threads, direct messages, voice and server management. The rules follow `plugins/plugin-discord/{allowlist,dm-access,staleness,message-coalesce,service}.ts` on `develop` and expand across child specs:

- [Debouncer and turn drain](./debouncer.md) — per-channel message batching, bounded pointer context, turn attempts, and shutdown drain
- [Guild management and pairing](./guildManagement.md) — fail-closed structural gates, Administrator rejection, template limits, and owner pairing rate limits
- [Voice and audio lanes](./voice.md) — exclusive channel claims, audio lane priority, transcription lifecycle, and clean disconnect teardown
- [Group coordination and account policy](./coordination.md) — multi-bot speaker leases, reply-budget loop prevention, and token-bound disconnect policy

## Story: Route Discord messages and commands through the account that received them

> As a Discord server owner, I want account policies to apply equally to messages and interactions, and replies to remain in the correct channel or thread.

### Account DM and guild rules decide admission before an agent turn

A disabled policy denies access. Direct allowlists and pairing use the configured account; administrators are accepted in pairing mode. For a guild allowlist, the guild must match and a configured channel list must also match. Channels can override their guild's mention requirement. A bot-created auto-thread bypasses that requirement. Slash commands still need their separately resolved command role.

```quint
type DiscordDmMode = DiscordDmOpen | DiscordDmDisabled | DiscordDmAllowlist | DiscordDmPairing
type DiscordGroupMode = DiscordGroupOpen | DiscordGroupDisabled | DiscordGroupAllowlist
type DiscordScope = DiscordDirect | DiscordGuild | DiscordThread
type DiscordKind = DiscordMessage | DiscordSlashCommand
type DiscordAddressing = DiscordDefaultMention | DiscordRequireMention | DiscordDoNotRequireMention
type DiscordPolicy = { dmMode: DiscordDmMode, groupMode: DiscordGroupMode, guildAllowed: bool, channelListConfigured: bool, channelAllowed: bool, actorAllowed: bool, admin: bool, paired: bool, channelAddressing: DiscordAddressing, guildAddressing: DiscordAddressing, botAutoThread: bool }
type DiscordInbound = { accountId: str, epoch: int, channelId: str, messageId: str, senderId: str, scope: DiscordScope, inboundKind: DiscordKind, mentioned: bool, commandAllowed: bool }
pure def discordDirectAllowed(policy: DiscordPolicy): bool = {
  val mode = policy.dmMode
  match mode {
  | DiscordDmOpen => true
  | DiscordDmDisabled => false
  | DiscordDmAllowlist => policy.actorAllowed
  | DiscordDmPairing => policy.actorAllowed or policy.admin or policy.paired
  }
}
pure def discordGuildAllowed(policy: DiscordPolicy): bool = {
  val mode = policy.groupMode
  match mode {
  | DiscordGroupOpen => true
  | DiscordGroupDisabled => false
  | DiscordGroupAllowlist => policy.guildAllowed and (not(policy.channelListConfigured) or policy.channelAllowed)
  }
}
pure def discordNeedsMention(scope: DiscordScope, policy: DiscordPolicy): bool = scope != DiscordDirect and not(scope == DiscordThread and policy.botAutoThread) and (if (policy.channelAddressing != DiscordDefaultMention) policy.channelAddressing != DiscordDoNotRequireMention else policy.guildAddressing != DiscordDoNotRequireMention)
pure def discordInboundAllowed(inbound: DiscordInbound, policy: DiscordPolicy): bool = (if (inbound.scope == DiscordDirect) discordDirectAllowed(policy) else discordGuildAllowed(policy)) and (if (inbound.inboundKind == DiscordSlashCommand) inbound.commandAllowed else (not(discordNeedsMention(inbound.scope, policy)) or inbound.mentioned))
pure def lawDiscordDisabledDmBlocksCommand(inbound: DiscordInbound, policy: DiscordPolicy): bool = inbound.scope == DiscordDirect and policy.dmMode == DiscordDmDisabled implies not(discordInboundAllowed(inbound, policy))
pure def lawDiscordDisabledGroupBlocksMessage(inbound: DiscordInbound, policy: DiscordPolicy): bool = inbound.scope != DiscordDirect and policy.groupMode == DiscordGroupDisabled implies not(discordInboundAllowed(inbound, policy))
```

### Every accepted Discord event keeps the captured account and channel

The transport validates message identity, and the shell scopes each session to the bot account and credential epoch. An accepted message or interaction is delivered at most once per session. Disconnect retires the epoch and clears all processing authority. The provider identity is kept on the deliveryEffect turn. Discovered by the proof: session epochs and accepted turn counts are never negative, so connecting always advances to a positive epoch.

```quint
type DiscordCaller = DiscordGateway | DiscordExternal
type DiscordSession = { accountId: str, epoch: int, connected: bool, seen: Set[str], accepted: int }
type DiscordEffect = AdmitDiscordTurn({ accepted: DiscordInbound })
type DiscordStep = { state: DiscordSession, out: List[DiscordEffect] }
pure val initial: DiscordSession = { accountId: "", epoch: 0, connected: false, seen: Set(), accepted: 0 }
pure val accountIdValues = Set("discord-1", "discord-2", "")
pure val sampleDiscordInbound: DiscordInbound = { accountId: "discord-1", epoch: 1, channelId: "channel", messageId: "event-1", senderId: "sender", scope: DiscordThread, inboundKind: DiscordMessage, mentioned: false, commandAllowed: false }
pure val inboundValues = Set(sampleDiscordInbound, { ...sampleDiscordInbound, mentioned: true }, { ...sampleDiscordInbound, epoch: 2 }, { ...sampleDiscordInbound, accountId: "discord-2" }, { ...sampleDiscordInbound, scope: DiscordDirect, inboundKind: DiscordSlashCommand, commandAllowed: true })
pure val sampleDiscordPolicy: DiscordPolicy = { dmMode: DiscordDmPairing, groupMode: DiscordGroupAllowlist, guildAllowed: true, channelListConfigured: true, channelAllowed: true, actorAllowed: false, admin: false, paired: false, channelAddressing: DiscordDefaultMention, guildAddressing: DiscordRequireMention, botAutoThread: true }
pure val policyValues = Set(sampleDiscordPolicy, { ...sampleDiscordPolicy, channelAllowed: false }, { ...sampleDiscordPolicy, paired: true }, { ...sampleDiscordPolicy, dmMode: DiscordDmDisabled })
pure def canConnectDiscord(s: DiscordSession, by: DiscordCaller, accountId: str): bool = by == DiscordGateway and not(s.connected) and accountId != ""
pure def connectDiscord(s: DiscordSession, by: DiscordCaller, accountId: str): DiscordSession = { accountId: accountId, epoch: s.epoch + 1, connected: true, seen: Set(), accepted: 0 }
pure def canDisconnectDiscord(s: DiscordSession, by: DiscordCaller): bool = by == DiscordGateway and s.connected
pure def disconnectDiscord(s: DiscordSession, by: DiscordCaller): DiscordSession = { ...s, connected: false, seen: Set(), accepted: 0 }
pure def canAdmitDiscord(s: DiscordSession, by: DiscordCaller, inbound: DiscordInbound, policy: DiscordPolicy): bool = by == DiscordGateway and s.connected and inbound.accountId == s.accountId and inbound.epoch == s.epoch and inbound.channelId != "" and inbound.senderId != "" and inbound.messageId != "" and not(s.seen.contains(inbound.messageId)) and discordInboundAllowed(inbound, policy)
pure def admitDiscord(s: DiscordSession, by: DiscordCaller, inbound: DiscordInbound, policy: DiscordPolicy): DiscordStep = { state: { ...s, seen: s.seen.union(Set(inbound.messageId)), accepted: s.accepted + 1 }, out: List(AdmitDiscordTurn({ accepted: inbound })) }
pure def discordEffectMatches(s: DiscordSession, deliveryEffect: DiscordEffect): bool = match deliveryEffect { | AdmitDiscordTurn(delivery) => delivery.accepted.accountId == s.accountId and delivery.accepted.epoch == s.epoch and not(s.seen.contains(delivery.accepted.messageId)) }
pure def stepDiscordNeverMovesTurn(before: DiscordSession, after: DiscordSession, out: List[DiscordEffect]): bool = out.every(deliveryEffect => before.connected and discordEffectMatches(before, deliveryEffect))
pure def alwaysDiscordConnectedHasAccount(s: DiscordSession): bool = s.epoch >= 0 and s.accepted >= 0 and (s.connected implies s.accountId != "" and s.epoch > 0)
pure def sometimesDiscordIngested(s: DiscordSession): bool = s.accepted > 0
pure val eval_witness_sometimesDiscordIngested = (("connectDiscord", DiscordGateway, "discord-1"), ("admitDiscord", DiscordGateway, sampleDiscordInbound, sampleDiscordPolicy))
```

### The bot token leaves only to Discord's gateway login

`DISCORD_API_TOKEN` and `DISCORD_LOCAL_CLIENT_SECRET` are secret settings the plugin owns. The runtime never reads them as text; the connector takes the bot token in through `SecretDiscordToken` and lets it out only to the gateway login, through `declassifyToDiscordLogin`, and to the non-reversible SHA-256 token fingerprint, through `declassifyToDiscordTokenFingerprint`. The local desktop IPC service checks `DISCORD_LOCAL_CLIENT_SECRET` presence through `SecretDiscordLocalClientSecret` without exposing it as text.

```quint
import setting.* from "../kinds/setting"
type SecretDiscordToken = str
type SecretDiscordLocalClientSecret = str
pure val discordApiToken: Setting = { key: "DISCORD_API_TOKEN", aliases: [], secret: true, fromProcess: false }
pure val discordLocalClientSecret: Setting = { key: "DISCORD_LOCAL_CLIENT_SECRET", aliases: [], secret: true, fromProcess: false }
pure def declassifyToDiscordLogin(t: SecretDiscordToken): str = t
pure def declassifyToDiscordTokenFingerprint(t: SecretDiscordToken): str = t
```

## Story: Keep Discord replies useful as the conversation moves on

> As a Discord participant, I want chat batching to preserve message order and media, and stale responses to follow the channel policy.

### A stale response is tagged, suppressed, or left alone by its policy

The shell supplies monotonically observed channel sequence counts. The number of messages since the response started is clamped to zero when a count is unavailable or behind. A reply past the threshold is suppressed in skip mode and tagged in tag mode. Ignore mode never marks a response stale.

```quint
type DiscordStaleness = DiscordTagStale | DiscordSkipStale | DiscordIgnoreStale
type DiscordReplyDecision = DiscordSendFresh | DiscordSendTagged | DiscordSuppressReply
pure def discordMessagesSince(startedAt: int, currentSequence: int): int = if (currentSequence > startedAt) currentSequence - startedAt else 0
pure def discordStalenessDecision(behavior: DiscordStaleness, enabledGuard: bool, threshold: int, startedAt: int, currentSequence: int): DiscordReplyDecision = if (not(enabledGuard) or behavior == DiscordIgnoreStale or discordMessagesSince(startedAt, currentSequence) <= threshold) DiscordSendFresh else if (behavior == DiscordSkipStale) DiscordSuppressReply else DiscordSendTagged
pure def lawDiscordIgnoresStaleness(threshold: int, startedAt: int, currentSequence: int): bool = discordStalenessDecision(DiscordIgnoreStale, true, threshold, startedAt, currentSequence) == DiscordSendFresh
```

### Each Discord reply part is stored once even when its send is repeated

Discord's client sends a message create again after a server error or a timeout, and Discord may already have stored the first one. Every create the connector sends, each channel or thread chunk and each direct message, carries its own fresh nonce of one to 25 characters and asks Discord to enforce it. Discord answers a create whose enforced nonce it already stored with that message instead of storing a copy, so a repeated create leaves one message.

```quint
type DiscordCreate = { nonce: str, nonceLength: int, enforceNonce: bool }
pure def discordCreateGuarded(post: DiscordCreate): bool = post.enforceNonce and post.nonce != "" and post.nonceLength > 0 and post.nonceLength <= 25
pure def discordKeptNonces(kept: List[str], post: DiscordCreate): List[str] = if (post.enforceNonce and kept.includes(post.nonce)) kept else kept.append(post.nonce)
pure val postValues = Set({ nonce: "n1", nonceLength: 24, enforceNonce: true }, { nonce: "n1", nonceLength: 24, enforceNonce: false }, { nonce: "", nonceLength: 0, enforceNonce: true }, { nonce: "n2", nonceLength: 26, enforceNonce: true })
pure val keptValues = Set(List(), List("n1"), List("n2"))
pure def lawDiscordRepeatedGuardedCreateIsKeptOnce(kept: List[str], post: DiscordCreate): bool = discordCreateGuarded(post) implies discordKeptNonces(discordKeptNonces(kept, post), post) == discordKeptNonces(kept, post)
```

### Outbound payload limits enforce message length and attachment bounds

Discord accepts text chunks of 1 to 2000 characters and at most 10 attachments per message, each up to 8 megabytes (8,388,608 bytes). Empty payloads with neither text nor attachments are rejected.

```quint
pure val DISCORD_MAX_TEXT_CHARS = 2000
pure val DISCORD_MAX_ATTACHMENTS = 10
pure val DISCORD_MAX_ATTACHMENT_BYTES = 8388608
pure def discordChunkValid(chunkLength: int, maxChars: int): bool = maxChars > 0 and maxChars <= DISCORD_MAX_TEXT_CHARS and chunkLength > 0 and chunkLength <= maxChars
pure def discordOutboundPayloadValid(hasText: bool, attachmentCount: int, maxAttachmentBytes: int): bool = (hasText or attachmentCount > 0) and attachmentCount >= 0 and attachmentCount <= DISCORD_MAX_ATTACHMENTS and (attachmentCount == 0 or (maxAttachmentBytes > 0 and maxAttachmentBytes <= DISCORD_MAX_ATTACHMENT_BYTES))
pure def lawDiscordOverTenAttachmentsRefused(hasText: bool, attachmentCount: int, maxAttachmentBytes: int): bool = attachmentCount > DISCORD_MAX_ATTACHMENTS implies not(discordOutboundPayloadValid(hasText, attachmentCount, maxAttachmentBytes))
pure def lawDiscordChunkNeverExceedsLimit(chunkLength: int, maxChars: int): bool = discordChunkValid(chunkLength, maxChars) implies chunkLength <= DISCORD_MAX_TEXT_CHARS
```

### A coalesced Discord batch keeps the ordered message and attachment identifiers

The batch starts with its ordered ingress candidates from one channel. Each admitted original contributes its attachments in provider order. The renderer retains the chosen anchor for delivery addressing.

```quint
type DiscordBatchItem = { originalId: str, originalChannel: str, attachments: List[str] }
pure def validDiscordBatch(items: List[DiscordBatchItem], channelId: str, maxBatch: int): bool = items.length() > 0 and items.length() <= maxBatch and items.every(batchEntry => batchEntry.originalId != "" and batchEntry.originalChannel == channelId)
pure def discordBatchIds(items: List[DiscordBatchItem]): List[str] = items.listMap(batchEntry => batchEntry.originalId)
pure def discordBatchAttachments(items: List[DiscordBatchItem]): List[str] = items.foldl(List(), (attachments, batchEntry) => batchEntry.attachments.foldl(attachments, (added, mediaId) => added.append(mediaId)))
pure val itemsValues = Set(List(), List({ originalId: "msg", originalChannel: "room", attachments: List("file") }))
pure def lawDiscordBatchKeepsMessageCount(items: List[DiscordBatchItem]): bool = discordBatchIds(items).length() == items.length()
```

## Story: Manage only the Discord server I authorized

> As a Discord server administrator, I want server changes to use the exact guild and current management grant.

### A structural server operation matches the account, guild, requester, and granted operation

The authenticated adapter supplies management authority for the exact guild and user. It verifies the live provider permissions before dispatch. A capability bound to a channel operation cannot authorize changing roles, moderation or invites.

```quint
type DiscordManagementKind = DiscordManageChannels | DiscordManageRoles | DiscordManageInvites | DiscordManageMembers | DiscordApplyTemplate
type DiscordManagement = { forAccount: str, forGuild: str, requestedBy: str, operation: DiscordManagementKind }
pure def mayManageDiscord(proposal: DiscordManagement, grant: DiscordManagement, providerAllows: bool): bool = proposal == grant and proposal.forAccount != "" and proposal.forGuild != "" and proposal.requestedBy != "" and providerAllows
pure val proposalValues = Set({ forAccount: "bot", forGuild: "guild", requestedBy: "member", operation: DiscordManageChannels }, { forAccount: "bot", forGuild: "", requestedBy: "member", operation: DiscordManageRoles })
pure val grantValues = proposalValues
pure def lawDiscordManagementCannotCrossGuild(proposal: DiscordManagement, grant: DiscordManagement, providerAllows: bool): bool = proposal.forGuild != grant.forGuild implies not(mayManageDiscord(proposal, grant, providerAllows))
```

### Discord messaging and server actions and providers declare their contexts, roles, and inputs

`DISCORD_MESSAGE` and `DISCORD_SERVER` expose messaging and guild operations across messaging, social, connectors, and admin contexts. `discordCapabilities` and `discordChannelState` provide connector capabilities and bounded channel context to callers, while `discordAccounts` is restricted to administrators.

```quint
import agent.* from "../kinds/agent"
import actionInput as I from "../core/actionInput"
type DiscordMessageInput =
  | Send({ channelId: str, text: str, accountId: I::MaybeText })
  | Edit({ channelId: str, messageId: str, text: str, accountId: I::MaybeText })
  | Delete({ channelId: str, messageId: str, accountId: I::MaybeText })
  | React({ channelId: str, messageId: str, emoji: str, accountId: I::MaybeText })
  | Pin({ channelId: str, messageId: str, accountId: I::MaybeText })
  | ReadHistory({ channelId: str, limit: I::MaybeInt, accountId: I::MaybeText })
  | Search({ channelId: str, query: str, limit: I::MaybeInt, accountId: I::MaybeText })
  | CreateThread({ channelId: str, name: str, messageId: I::MaybeText, accountId: I::MaybeText })
type DiscordServerInput =
  | ListServers({ accountId: I::MaybeText })
  | ListChannels({ guildId: I::MaybeText, accountId: I::MaybeText })
  | GetUser({ userId: str, accountId: I::MaybeText })
  | GetChannelInfo({ channelId: str, accountId: I::MaybeText })
  | ManageServer({ guildId: str, operation: str, accountId: I::MaybeText, auditReason: I::MaybeText, name: I::MaybeText, channelId: I::MaybeText, channelType: I::MaybeText, parentId: I::MaybeText, topic: I::MaybeText, roleId: I::MaybeText, memberId: I::MaybeText, targetId: I::MaybeText, permissions: I::MaybeTexts, allowPermissions: I::MaybeTexts, denyPermissions: I::MaybeTexts, maxAgeSeconds: I::MaybeInt, maxUses: I::MaybeInt, durationSeconds: I::MaybeInt, templateId: I::MaybeText })
pure val discordMessage: Action = { name: "DISCORD_MESSAGE", contexts: Set(C::Messaging, C::Social, C::Connectors, C::Admin), ownContexts: Set(), role: Z::Guest, via: Z::gateRoles.mapBy(r => senderName(DiscordExternal)), machine: reflected, effects: [] }
pure val discordServer: Action = { name: "DISCORD_SERVER", contexts: Set(C::Messaging, C::Social, C::Connectors, C::Admin), ownContexts: Set(), role: Z::Guest, via: Z::gateRoles.mapBy(r => senderName(DiscordExternal)), machine: reflected, effects: [] }
pure val discordCapabilities: Provider = { name: "discordCapabilities", contexts: Set(C::Messaging, C::Social, C::Connectors, C::Admin), ownContexts: Set(), role: Z::Guest, ownerOnly: false }
pure val discordChannelState: Provider = { name: "discordChannelState", contexts: Set(C::Messaging, C::Social, C::Connectors), ownContexts: Set(), role: Z::Guest, ownerOnly: false }
pure val discordAccounts: Provider = { name: "discordAccounts", contexts: Set(C::Admin, C::Connectors, C::Messaging), ownContexts: Set(), role: Z::Admin, ownerOnly: false }
```
