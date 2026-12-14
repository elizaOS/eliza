# Signal

The owner's own Signal account, held by the agent over end-to-end encrypted Signal protocol transport (real Signal service / network-boundary emulator or an authenticated loopback Android bridge), read and written for the owner and, under strict anti-injection and approval rules, by the agent:

- [Outside](./outside.md): a read whose late answers are refused, an attempt sent once with an honest outcome, a review of what was shown, and a time-bounded undo window
- [Account](./account.md): creating a new primary Signal account, linking an existing account as a secondary device, linking and unlinking companion devices from a primary device, migrating from another device via SVR2 PIN, direct device transfer SAS or encrypted backup, flood waits, revocation, sign-out and local keystore wipe
- [Chats](./chats.md): the device's chat list, filters, message requests, search, single-use cursors, pin/mute/archive/block actions and unread/request counts
- [Conversation](./conversation.md): one open 1:1, Group V2 or Note to Self thread, safety number verification gate, message request gate, bounded edits, owner-reviewed delete-for-everyone, disappearing message timers and Group V2 admin mutations
- [Notices](./notices.md): notices of new decrypted Signal messages from the update loop, suppression for muted, archived, blocked, request and open chats, and withdrawal on read or sign-out
- [Agent](./agent.md): full agentic Signal control with strict anti-injection boundaries, Proposal-Only default, allowlist-scoped autonomous replies, owner-reviewed critical operations, actions, providers and inbound triage evaluator

## Story: Protect Signal transport boundaries, settings and protocol limits

> As the owner, I want Signal bridge tokens and local keystore keys kept as secrets, loopback bridge requests authenticated strictly on `127.0.0.1` with a matching token, and message sizes, read limits and disappearing timers bounded.

### Loopback bridge and keystore secrets leave only to their named sinks

`ALPHA_SIGNAL_BRIDGE_TOKEN` authenticates local loopback requests between the agent and the Android headless core Signal bridge. `SIGNAL_STORE_KEY` encrypts the local Signal keystore at rest. Neither is read as plain text; each leaves only through its declared egress declassifier.

```quint
import setting.* from "../kinds/setting"

type SecretSignalBridgeToken = str
type SecretSignalStoreKey = str

pure val signalBridgeToken: Setting = { key: "ALPHA_SIGNAL_BRIDGE_TOKEN", aliases: [], secret: true, fromProcess: false }
pure val signalStoreKey: Setting = { key: "SIGNAL_STORE_KEY", aliases: [], secret: true, fromProcess: false }

pure def declassifyToSignalBridgeHeader(token: SecretSignalBridgeToken): str = token
pure def declassifyToSignalBridgeVerify(token: SecretSignalBridgeToken): str = token
pure def declassifyToSignalKeystore(key: SecretSignalStoreKey): str = key
```

### The loopback Signal bridge admits only authenticated local requests

A request to the Android loopback Signal bridge is admitted only when it targets `127.0.0.1` and carries a bearer token matching the per-launch secret in constant time.

```quint
pure def signalBridgeAdmits(loopback: bool, tokenMatch: bool): bool = loopback and tokenMatch

pure def lawNonLoopbackBridgeDenied(tokenMatch: bool): bool = not(signalBridgeAdmits(false, tokenMatch))
pure def lawBadTokenBridgeDenied(loopback: bool): bool = not(signalBridgeAdmits(loopback, false))
```

### Signal reads, message lengths and disappearing timers obey protocol bounds

Agent reads are bounded to 1..50 items, outbound text messages to 4096 characters, and disappearing message timers to Signal's discrete timer options (off, 30 seconds, 5 minutes, 1 hour, 24 hours, 1 week, 4 weeks).

```quint
pure val SIGNAL_MAX_READ_LIMIT = 50
pure val SIGNAL_MAX_MESSAGE_CHARS = 4096
pure val SIGNAL_MAX_EDIT_COUNT = 10
pure val SIGNAL_MAX_PIN_TRIES = 10

pure def validSignalReadLimit(limit: int): bool = limit >= 1 and limit <= SIGNAL_MAX_READ_LIMIT

pure def validDisappearingSeconds(secs: int): bool =
  secs == 0 or secs == 30 or secs == 300 or secs == 3600 or secs == 86400 or secs == 604800 or secs == 2419200

pure def lawReadLimitBounded(limit: int): bool =
  validSignalReadLimit(limit) implies (limit >= 1 and limit <= 50)

pure def lawNegativeDisappearingTimerRefused(secs: int): bool =
  secs < 0 implies not(validDisappearingSeconds(secs))
```
