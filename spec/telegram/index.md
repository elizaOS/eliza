# Telegram

Telegram reaches the agent two ways. A bot credential supplies Bot API updates, and the bot rules below follow `plugins/plugin-telegram/{README.md,src/poller-lock.ts,src/dm-policy.ts,src/messageManager.ts,src/sender-auth.ts}` on `develop` at `51aad7ee8a82e1b8e6fa1908ed76d0c344c75d55`. The owner's own user account is held by the agent over MTProto, and is read and written for the owner and, on the owner's approval, by the agent:

- [Outside](./outside.md): a read whose late answers are refused, an attempt sent once with an honest outcome, and a review of what was shown
- [Account](./account.md): phone code, two-factor password and QR sign-in of a user account, flood waits, revocation, sign-out and the session kept across restarts
- [Chats](./chats.md): the device's chat list, its filters, folders, search, single-use cursors, mute and counts
- [Conversation](./conversation.md): one open chat on the device, its pages, visible-only mark read, replies, sends, edits, deletes and reactions
- [Notices](./notices.md): notices of new messages from the agent's update loop, and their withdrawal
- [Agent](./agent.md): what the agent may read, and a send it makes only on the owner's approval of the exact text

## Story: Run one Telegram long-poller for each bot credential

> As a Telegram bot owner, I want the full and standalone modes to share one claim so a second client cannot interrupt the active poller.

### Only the current poller can mark its claim healthy, terminated or released

The claim is scoped to one credential handle, with its token held only by the shell. A disconnected or quiet poller retains ownership. An explicit terminal observation allows a new instance to claim the credential. A completion or release from the previous instance cannot affect the new one.

```quint
type TelegramMode = TelegramFull | TelegramStandalone
type TelegramCaller = TelegramHost | TelegramExternal
type TelegramPollerPhase = TelegramUnclaimed | TelegramStarting | TelegramConnected | TelegramTerminated
type TelegramClaim = { instanceId: str, ownerId: str, accountId: str, mode: TelegramMode, generation: int }
type TelegramPoller = { claim: TelegramClaim, phase: TelegramPollerPhase, lastUpdate: int }
pure val emptyTelegramClaim: TelegramClaim = { instanceId: "", ownerId: "", accountId: "", mode: TelegramFull, generation: 0 }
pure val initial: TelegramPoller = { claim: emptyTelegramClaim, phase: TelegramUnclaimed, lastUpdate: 0 }
pure val sampleTelegramClaim: TelegramClaim = { instanceId: "poller-1", ownerId: "owner", accountId: "bot", mode: TelegramFull, generation: 1 }
pure val claimValues = Set(sampleTelegramClaim, { ...sampleTelegramClaim, instanceId: "poller-2", generation: 2, mode: TelegramStandalone })
pure val updatedAtValues = Set(0, 1, 2, 6)
pure def validTelegramClaim(claim: TelegramClaim): bool = claim.instanceId != "" and claim.ownerId != "" and claim.accountId != "" and claim.generation > 0
pure def canClaimTelegramPoller(s: TelegramPoller, by: TelegramCaller, claim: TelegramClaim): bool = by == TelegramHost and validTelegramClaim(claim) and claim.generation > s.claim.generation and (s.phase == TelegramUnclaimed or s.phase == TelegramTerminated)
pure def claimTelegramPoller(s: TelegramPoller, by: TelegramCaller, claim: TelegramClaim): TelegramPoller = { claim: claim, phase: TelegramStarting, lastUpdate: 0 }
pure def canConnectTelegramPoller(s: TelegramPoller, by: TelegramCaller, claim: TelegramClaim, updatedAt: int): bool = by == TelegramHost and s.phase == TelegramStarting and s.claim == claim and updatedAt >= 0
pure def connectTelegramPoller(s: TelegramPoller, by: TelegramCaller, claim: TelegramClaim, updatedAt: int): TelegramPoller = { ...s, phase: TelegramConnected, lastUpdate: updatedAt }
pure def canObserveTelegramUpdate(s: TelegramPoller, by: TelegramCaller, claim: TelegramClaim, updatedAt: int): bool = by == TelegramHost and s.phase == TelegramConnected and s.claim == claim and updatedAt >= s.lastUpdate
pure def observeTelegramUpdate(s: TelegramPoller, by: TelegramCaller, claim: TelegramClaim, updatedAt: int): TelegramPoller = { ...s, lastUpdate: updatedAt }
pure def canTerminateTelegramPoller(s: TelegramPoller, by: TelegramCaller, claim: TelegramClaim): bool = by == TelegramHost and (s.phase == TelegramStarting or s.phase == TelegramConnected) and s.claim == claim
pure def terminateTelegramPoller(s: TelegramPoller, by: TelegramCaller, claim: TelegramClaim): TelegramPoller = { ...s, phase: TelegramTerminated }
pure def canReleaseTelegramPoller(s: TelegramPoller, by: TelegramCaller, claim: TelegramClaim): bool = by == TelegramHost and s.phase != TelegramUnclaimed and s.claim == claim
pure def releaseTelegramPoller(s: TelegramPoller, by: TelegramCaller, claim: TelegramClaim): TelegramPoller = { claim: { ...emptyTelegramClaim, generation: s.claim.generation }, phase: TelegramUnclaimed, lastUpdate: 0 }
pure def alwaysTelegramActiveClaimIsValid(s: TelegramPoller): bool = s.phase != TelegramUnclaimed implies validTelegramClaim(s.claim)
pure def stepTelegramClaimGenerationNeverFalls(before: TelegramPoller, after: TelegramPoller): bool = after.claim.generation >= before.claim.generation
pure def sometimesTelegramReplacesTerminated(s: TelegramPoller): bool = s.phase == TelegramStarting and s.claim.generation == 2 and s.claim.instanceId == "poller-2"
pure val eval_witness_sometimesTelegramReplacesTerminated = (("claimTelegramPoller", TelegramHost, sampleTelegramClaim), ("terminateTelegramPoller", TelegramHost, sampleTelegramClaim), ("claimTelegramPoller", TelegramHost, { ...sampleTelegramClaim, instanceId: "poller-2", generation: 2, mode: TelegramStandalone }))
```

### The bot token leaves only to the bot client and the poller's credential fingerprint

`TELEGRAM_BOT_TOKEN` is a secret setting the plugin owns. The runtime never
reads it as text; the connector takes it in through `SecretTelegramBotToken`
and lets it out only to the Telegraf client it opens, through
`declassifyToTelegramBot`, and to the SHA-256 digest that names the credential
handle a poller claims, through `declassifyToTelegramPollerFingerprint`.

```quint
import setting.* from "../kinds/setting"
type SecretTelegramBotToken = str
pure val telegramBotToken: Setting = { key: "TELEGRAM_BOT_TOKEN", aliases: [], secret: true, fromProcess: false }
pure def declassifyToTelegramBot(t: SecretTelegramBotToken): str = t
pure def declassifyToTelegramPollerFingerprint(t: SecretTelegramBotToken): str = t
```

## Story: Read a Telegram chat and reply under its account and topic rules

> As a Telegram owner, I want messages stored only from permitted chats, and commands and replies sent only under the account's policy.

### The effective Telegram allowlist can deny all chats, and DMs default to pairing when no list is set

A nonempty per-account allowlist takes precedence in full service mode. A configured global list, including the empty list, is authoritative for all chat scopes. A malformed configuration denies all. Without any list, non-DMs are admitted and DMs defer to their configured policy. Pairing requests are offered only by that policy and are distinct from an admitted turn.

```quint
type TelegramChatScope = TelegramDirect | TelegramGroup | TelegramTopic | TelegramChannel
type TelegramDmPolicy = TelegramOpen | TelegramPairing | TelegramAllowlist | TelegramDisabled
type TelegramChatList = TelegramNoList | TelegramInvalidList | TelegramConfigured({ chats: Set[str] })
type TelegramAdmission = TelegramAdmitted | TelegramNeedsPairing | TelegramDenied
type TelegramChatPolicy = { accountList: Set[str], globalList: TelegramChatList, dmPolicy: TelegramDmPolicy, pairedSender: bool }
pure def telegramChatAdmission(scope: TelegramChatScope, chatId: str, policy: TelegramChatPolicy): TelegramAdmission = {
  val globalChats = policy.globalList
  if (chatId == "") TelegramDenied else if (policy.accountList.size() > 0) (if (policy.accountList.contains(chatId)) TelegramAdmitted else TelegramDenied) else match globalChats {
  | TelegramInvalidList => TelegramDenied
  | TelegramConfigured(config) => if (config.chats.contains(chatId)) TelegramAdmitted else TelegramDenied
  | TelegramNoList => if (scope != TelegramDirect or policy.dmPolicy == TelegramOpen or (policy.dmPolicy == TelegramPairing and policy.pairedSender)) TelegramAdmitted else if (policy.dmPolicy == TelegramPairing) TelegramNeedsPairing else TelegramDenied
  }
}
pure def lawTelegramEmptyListDenies(scope: TelegramChatScope, chatId: str): bool = telegramChatAdmission(scope, chatId, { accountList: Set(), globalList: TelegramConfigured({ chats: Set() }), dmPolicy: TelegramOpen, pairedSender: true }) == TelegramDenied
```

### An admitted command keeps its sender and a reply stays in its account, chat and topic

The trusted adapter compares the same canonical entity resolved for the incoming message with the role used for slash-command authorization. Commands requiring the owner or an administrator compare that role before being sent to the core dispatcher. Ordinary admitted events store silently when auto-reply is off or the connector is passive. The reply address copies the source account, chat, forum topic and message identity.

```quint
type TelegramCommand = TelegramOrdinary | TelegramPublicCommand | TelegramOwnerCommand | TelegramAdminCommand
type TelegramRole = { isOwner: bool, isAdmin: bool }
type TelegramReplyMode = TelegramIgnore | TelegramStore | TelegramReply
type TelegramInbound = { eventAccount: str, eventChat: str, topicId: str, eventMessageId: str, senderEntity: str, chatScope: TelegramChatScope, command: TelegramCommand }
type TelegramAddress = { accountId: str, chatId: str, threadId: str, replyTo: str }
pure def telegramCommandAllowed(command: TelegramCommand, role: TelegramRole): bool = match command {
  | TelegramOrdinary => true
  | TelegramPublicCommand => true
  | TelegramOwnerCommand => role.isOwner
  | TelegramAdminCommand => role.isAdmin
}
pure def telegramMessageDisposition(inbound: TelegramInbound, policy: TelegramChatPolicy, role: TelegramRole, autoReply: bool, passive: bool): TelegramReplyMode = if (inbound.eventAccount == "" or inbound.eventMessageId == "" or inbound.senderEntity == "" or (inbound.chatScope == TelegramTopic and inbound.topicId == "") or telegramChatAdmission(inbound.chatScope, inbound.eventChat, policy) != TelegramAdmitted or not(telegramCommandAllowed(inbound.command, role))) TelegramIgnore else if (inbound.command != TelegramOrdinary or (autoReply and not(passive))) TelegramReply else TelegramStore
pure def telegramReplyAddress(inbound: TelegramInbound): TelegramAddress = { accountId: inbound.eventAccount, chatId: inbound.eventChat, threadId: if (inbound.chatScope == TelegramTopic) inbound.topicId else "", replyTo: inbound.eventMessageId }
pure val inboundValues = Set({ eventAccount: "bot", eventChat: "123", topicId: "", eventMessageId: "message", senderEntity: "sender", chatScope: TelegramDirect, command: TelegramOrdinary }, { eventAccount: "bot", eventChat: "-456", topicId: "7", eventMessageId: "message", senderEntity: "admin", chatScope: TelegramTopic, command: TelegramAdminCommand })
pure val policyValues = Set({ accountList: Set(), globalList: TelegramNoList, dmPolicy: TelegramOpen, pairedSender: false }, { accountList: Set(), globalList: TelegramConfigured({ chats: Set("123") }), dmPolicy: TelegramPairing, pairedSender: false }, { accountList: Set("-456"), globalList: TelegramInvalidList, dmPolicy: TelegramDisabled, pairedSender: false })
pure val roleValues = Set({ isOwner: false, isAdmin: false }, { isOwner: true, isAdmin: true })
pure def lawTelegramPassiveOrdinaryDoesNotReply(inbound: TelegramInbound, policy: TelegramChatPolicy, role: TelegramRole): bool = inbound.command == TelegramOrdinary implies telegramMessageDisposition(inbound, policy, role, true, true) != TelegramReply
pure def lawTelegramReplyKeepsAccountAndChat(inbound: TelegramInbound): bool = telegramReplyAddress(inbound).accountId == inbound.eventAccount and telegramReplyAddress(inbound).chatId == inbound.eventChat
```

## Story: Verify Bot API webhooks, deduplicate updates, and respect rate limits during graceful drain

> As a Telegram bot operator, I want webhook requests rejected when the secret token is missing or invalid, duplicate or stale update offsets ignored, outbound 429 retry-after cooldowns respected, and shutdown to drain in-flight sends cleanly.

### Bot webhook requests require a matching secret when enabled and advance update offsets strictly monotonically

When a webhook secret is configured, an incoming webhook update is accepted only when the shell verifies a constant-time match against the configured secret. Every accepted update must carry an update id strictly greater than the high-water offset so stale or replayed updates are ignored.

```quint
type TelegramWebhookGuardState = { configured: bool, requireSecret: bool, lastUpdateId: int }
pure val initialWebhookGuard: TelegramWebhookGuardState = { configured: false, requireSecret: true, lastUpdateId: 0 }
pure def telegramWebhookAccepts(webhook: TelegramWebhookGuardState, updateId: int, secretMatched: bool): bool =
  webhook.configured and updateId > webhook.lastUpdateId and (not(webhook.requireSecret) or secretMatched)
pure def telegramWebhookAdvance(webhook: TelegramWebhookGuardState, updateId: int, secretMatched: bool): TelegramWebhookGuardState =
  if (telegramWebhookAccepts(webhook, updateId, secretMatched)) { ...webhook, lastUpdateId: updateId } else webhook
pure val webhookValues = Set(
  { configured: false, requireSecret: true, lastUpdateId: 0 },
  { configured: true, requireSecret: true, lastUpdateId: 0 },
  { configured: true, requireSecret: true, lastUpdateId: 5 },
  { configured: true, requireSecret: false, lastUpdateId: 5 },
)
pure val updateIdValues = Set(-1, 0, 1, 5, 6)
pure def lawWebhookRejectsMissingSecret(webhook: TelegramWebhookGuardState, updateId: int): bool =
  webhook.requireSecret implies not(telegramWebhookAccepts(webhook, updateId, false))
pure def lawWebhookRejectsNonIncreasingOffset(webhook: TelegramWebhookGuardState, updateId: int, secretMatched: bool): bool =
  updateId <= webhook.lastUpdateId implies not(telegramWebhookAccepts(webhook, updateId, secretMatched))
pure def lawWebhookOffsetNeverRegresses(webhook: TelegramWebhookGuardState, updateId: int, secretMatched: bool): bool =
  telegramWebhookAdvance(webhook, updateId, secretMatched).lastUpdateId >= webhook.lastUpdateId
pure def lawWebhookAcceptsStrictlyHigherOffsetOnce(webhook: TelegramWebhookGuardState, updateId: int, secretMatched: bool): bool = {
  val advanced = telegramWebhookAdvance(webhook, updateId, secretMatched)
  telegramWebhookAccepts(webhook, updateId, secretMatched) implies not(telegramWebhookAccepts(advanced, updateId, secretMatched))
}
```

### Outbound Bot API sends obey bounded 429 retry-after cooldowns and drain in-flight work before stopping

Retry delays from Telegram 429 `retry_after` responses clamp into `[1000, 120000]` milliseconds. New outbound sends are refused during an active cooldown or while draining. Shutdown finishes only once every in-flight send settles.

```quint
pure val TELEGRAM_MIN_RETRY_MS = 1000
pure val TELEGRAM_MAX_RETRY_MS = 120000
type TelegramDeliveryPhase = DeliveryActive | DeliveryDraining | DeliveryStopped
type TelegramDeliveryState = { phase: TelegramDeliveryPhase, inFlight: int, cooldownUntilMs: int, rateLimitHits: int }
pure val initialDeliveryState: TelegramDeliveryState = { phase: DeliveryActive, inFlight: 0, cooldownUntilMs: 0, rateLimitHits: 0 }
pure def computeTelegramRetryDelayMs(retryAfterSec: int): int = {
  val rawDelayMs = retryAfterSec * 1000
  if (rawDelayMs < TELEGRAM_MIN_RETRY_MS) TELEGRAM_MIN_RETRY_MS else if (rawDelayMs > TELEGRAM_MAX_RETRY_MS) TELEGRAM_MAX_RETRY_MS else rawDelayMs
}
pure def telegramOutboundAllowed(delivery: TelegramDeliveryState, nowMs: int): bool =
  delivery.phase == DeliveryActive and delivery.inFlight >= 0 and nowMs >= delivery.cooldownUntilMs
pure def beginTelegramOutbound(delivery: TelegramDeliveryState): TelegramDeliveryState =
  { ...delivery, inFlight: delivery.inFlight + 1 }
pure def completeTelegramOutbound(delivery: TelegramDeliveryState): TelegramDeliveryState =
  if (delivery.inFlight > 0) { ...delivery, inFlight: delivery.inFlight - 1 } else delivery
pure def recordTelegramRateLimit(delivery: TelegramDeliveryState, nowMs: int, retryAfterSec: int): TelegramDeliveryState = {
  val target = nowMs + computeTelegramRetryDelayMs(retryAfterSec)
  {
    ...delivery,
    inFlight: if (delivery.inFlight > 0) delivery.inFlight - 1 else 0,
    cooldownUntilMs: if (target > delivery.cooldownUntilMs) target else delivery.cooldownUntilMs,
    rateLimitHits: delivery.rateLimitHits + 1,
  }
}
pure def beginTelegramDrain(delivery: TelegramDeliveryState): TelegramDeliveryState =
  if (delivery.phase == DeliveryActive) { ...delivery, phase: DeliveryDraining } else delivery
pure def telegramDrainReady(delivery: TelegramDeliveryState): bool =
  delivery.phase == DeliveryDraining and delivery.inFlight == 0
pure def finishTelegramDrain(delivery: TelegramDeliveryState): TelegramDeliveryState =
  if (telegramDrainReady(delivery)) { ...delivery, phase: DeliveryStopped } else delivery
pure val deliveryValues = Set(
  initialDeliveryState,
  { phase: DeliveryActive, inFlight: 1, cooldownUntilMs: 0, rateLimitHits: 0 },
  { phase: DeliveryDraining, inFlight: 1, cooldownUntilMs: 0, rateLimitHits: 0 },
  { phase: DeliveryDraining, inFlight: 0, cooldownUntilMs: 5000, rateLimitHits: 1 },
)
pure val nowMsValues = Set(0, 1000, 5000, 10000)
pure val retryAfterSecValues = Set(-1, 0, 2, 30, 300)
pure def lawRetryDelayBounded(retryAfterSec: int): bool = {
  val delay = computeTelegramRetryDelayMs(retryAfterSec)
  delay >= TELEGRAM_MIN_RETRY_MS and delay <= TELEGRAM_MAX_RETRY_MS
}
pure def lawRateLimitEnforcesCooldown(delivery: TelegramDeliveryState, nowMs: int, retryAfterSec: int): bool = {
  val after = recordTelegramRateLimit(delivery, nowMs, retryAfterSec)
  nowMs >= 0 implies (not(telegramOutboundAllowed(after, nowMs)) and after.cooldownUntilMs >= nowMs + TELEGRAM_MIN_RETRY_MS)
}
pure def lawDrainBlocksNewOutboundAndWaitsForInFlight(delivery: TelegramDeliveryState, nowMs: int): bool = {
  val draining = beginTelegramDrain(delivery)
  (delivery.phase == DeliveryActive and delivery.inFlight > 0) implies (not(telegramOutboundAllowed(draining, nowMs)) and not(telegramDrainReady(draining)))
}
```
