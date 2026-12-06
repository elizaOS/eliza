# iMessage Context and Safety

Bounded context windows for iMessage providers, connector setup state projection, and fail-closed contact identifier and pagination validation.

## Story: Keep iMessage provider context windows bounded and deduplicated

> As an agent operator, I want iMessage provider context to stay strictly bounded and deduplicated so prompt tokens do not grow unboundedly across busy threads.

### Provider context caps recent chats and messages with unique non-empty identifiers

The provider context tracks at most 8 unique chat identifiers and at most 6 unique message identifiers in recency order. Recording an existing identifier refreshes it without duplicating it; recording past the cap evicts the oldest entry. Clearing resets both windows.

```quint
pure val MAX_CONTEXT_CHATS = 8
pure val MAX_CONTEXT_MESSAGES = 6
pure val MAX_MESSAGE_PREVIEW_CHARS = 160
pure val MAX_ACTION_PAGE_LIMIT = 50
pure val MAX_ROUTE_MESSAGES_LIMIT = 500
type ContextWindow = { chatIds: List[str], messageIds: List[str], maxChats: int, maxMessages: int }
pure val initial: ContextWindow = { chatIds: List(), messageIds: List(), maxChats: MAX_CONTEXT_CHATS, maxMessages: MAX_CONTEXT_MESSAGES }
pure val chatIdValues = Set("", "c1", "c2", "c3")
pure val messageIdValues = Set("", "m1", "m2", "m3")
pure def appendBoundedUnique(items: List[str], entry: str, cap: int): List[str] = val deduped = items.select(existing => existing != entry); val appended = deduped.append(entry); if (appended.length() > cap) appended.tail() else appended
pure def canRecordChat(s: ContextWindow, chatId: str): bool = chatId != ""
pure def recordChat(s: ContextWindow, chatId: str): ContextWindow = { ...s, chatIds: appendBoundedUnique(s.chatIds, chatId, s.maxChats) }
pure def canRecordMessage(s: ContextWindow, messageId: str): bool = messageId != ""
pure def recordMessage(s: ContextWindow, messageId: str): ContextWindow = { ...s, messageIds: appendBoundedUnique(s.messageIds, messageId, s.maxMessages) }
pure def canClearContext(s: ContextWindow): bool = s.chatIds.length() > 0 or s.messageIds.length() > 0
pure def clearContext(s: ContextWindow): ContextWindow = initial
pure def alwaysContextBounded(s: ContextWindow): bool = s.maxChats == MAX_CONTEXT_CHATS and s.maxMessages == MAX_CONTEXT_MESSAGES and s.chatIds.length() <= s.maxChats and s.messageIds.length() <= s.maxMessages
pure def alwaysContextEntriesNonEmpty(s: ContextWindow): bool = s.chatIds.every(id => id != "") and s.messageIds.every(id => id != "")
pure def alwaysContextChatsUnique(s: ContextWindow): bool = s.chatIds.every(a => s.chatIds.select(b => b == a).length() == 1)
pure def alwaysContextMessagesUnique(s: ContextWindow): bool = s.messageIds.every(a => s.messageIds.select(b => b == a).length() == 1)
pure def sometimesContextPopulated(s: ContextWindow): bool = s.chatIds.length() > 0 and s.messageIds.length() > 0
pure def sometimesContextCleared(s: ContextWindow): bool = s.chatIds.length() == 0 and s.messageIds.length() == 0
pure val eval_refuse_canRecordChat = { chatId: "" }
pure val eval_refuse_canRecordMessage = { messageId: "" }
pure val eval_witness_sometimesContextPopulated = (("recordChat", "c1"), ("recordMessage", "m1"))
pure val eval_witness_sometimesContextCleared = (("recordChat", "c1"), "clearContext")
```

### The iMessage actions and providers are offered to the owner in messaging contexts

`IMESSAGE` is offered to the owner in phone, social, and connectors contexts with subactions `list_chats`, `list_messages`, `search_messages`, `send`, and `status`. Outbound sends file a provider-accepted effect receipt; read and status operations file none. `IMESSAGE_CONTACTS` is offered to the owner in phone, social, connectors, and contacts contexts to list, search, create, update, or delete Apple Contacts. `imessageCapabilities` exposes static transport limits in those contexts, and `imessageContext` exposes a bounded live snapshot only where the owner alone hears the reply.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
type ImessageActionInput =
  | ListChats({ limit: O::MaybeInt })
  | ListMessages({ chatId: O::MaybeText, limit: O::MaybeInt })
  | SearchMessages({ chatId: O::MaybeText, limit: O::MaybeInt, query: str })
  | Send({ chatId: O::MaybeText, mediaUrl: O::MaybeText, mediaUrls: O::MaybeTexts, text: O::MaybeText, to: O::MaybeText })
  | Status
type ImessageContactsActionInput =
  | ManageContacts({
      contactId: O::MaybeText,
      contactOp: O::MaybeText,
      emails: O::MaybeTexts,
      firstName: O::MaybeText,
      lastName: O::MaybeText,
      limit: O::MaybeInt,
      phones: O::MaybeTexts,
      query: O::MaybeText,
      removeEmails: O::MaybeTexts,
      removePhones: O::MaybeTexts
    })
pure val imessageAction: Action = {
  name: "IMESSAGE",
  contexts: Set(C::Phone, C::Social, C::Connectors),
  ownContexts: Set(),
  role: Z::Owner,
  via: Map(),
  machine: reflected,
  effects: [
    { name: "imessage.send", on: "Send", resource: "imessage.message", binding: Unmodeled("outbound iMessage delivery runs through the Delivery machine and external Messages or Blooio transport"), commit: ProviderAccepted }
  ]
}
pure val imessageContactsAction: Action = {
  name: "IMESSAGE_CONTACTS",
  contexts: Set(C::Phone, C::Social, C::Connectors, C::Contacts),
  ownContexts: Set(),
  role: Z::Owner,
  via: Map(),
  machine: reflected,
  effects: []
}
pure val imessageCapabilities: Provider = {
  name: "imessageCapabilities",
  contexts: Set(C::Phone, C::Social, C::Connectors, C::Contacts),
  ownContexts: Set(),
  role: Z::Owner,
  ownerOnly: false
}
pure val imessageContext: Provider = {
  name: "imessageContext",
  contexts: Set(C::Phone, C::Social, C::Connectors),
  ownContexts: Set(),
  role: Z::Owner,
  ownerOnly: true
}
```

## Story: Enforce fail-closed setup status, pagination bounds, and contact identifier safety

> As a host API consumer, I want setup status to reflect real transport readiness, message limits to stay bounded, and contact identifiers to reject path traversal and control characters.

### Setup status, pagination limits, and contact identifiers fail closed

An unregistered service is always idle; a connected service is paired; an available but disconnected service is configuring. Contact identifiers must be non-empty, validly URL-decoded, and free of control characters, path separators, and traversal segments. Positive message page limits clamp into the allowed range.

```quint
type SetupState = SetupIdle | SetupConfiguring | SetupPaired
type ContactIdCheck = { nonEmpty: bool, validEncoding: bool, hasControl: bool, hasSeparator: bool, hasTraversal: bool }
pure def imessageSetupState(registered: bool, available: bool, connected: bool): SetupState = if (not(registered)) SetupIdle else if (connected) SetupPaired else if (available) SetupConfiguring else SetupIdle
pure def contactIdSafe(check: ContactIdCheck): bool = check.nonEmpty and check.validEncoding and not(check.hasControl) and not(check.hasSeparator) and not(check.hasTraversal)
pure def clampMessagesLimit(requested: int, fallback: int, ceiling: int): int = if (requested <= 0) fallback else if (requested > ceiling) ceiling else requested
pure val checkValues = Set({ nonEmpty: true, validEncoding: true, hasControl: false, hasSeparator: false, hasTraversal: false }, { nonEmpty: true, validEncoding: true, hasControl: false, hasSeparator: false, hasTraversal: true }, { nonEmpty: true, validEncoding: true, hasControl: true, hasSeparator: false, hasTraversal: false }, { nonEmpty: false, validEncoding: false, hasControl: false, hasSeparator: true, hasTraversal: false })
pure def lawUnregisteredSetupIsIdle(available: bool, connected: bool): bool = imessageSetupState(false, available, connected) == SetupIdle
pure def lawTraversalContactIdRejected(check: ContactIdCheck): bool = check.hasTraversal implies not(contactIdSafe(check))
pure def lawControlContactIdRejected(check: ContactIdCheck): bool = check.hasControl implies not(contactIdSafe(check))
pure def lawClampedLimitWithinBounds(requested: int): bool = val n = clampMessagesLimit(requested, 50, MAX_ROUTE_MESSAGES_LIMIT); n >= 1 and n <= MAX_ROUTE_MESSAGES_LIMIT
```
