# Slack security

## Story: Reject forged, stale, or replayed Slack webhooks and untrusted inbound Slack file downloads

> As a workspace operator, I want inbound Slack webhooks verified for signature, freshness, and non-replay, and I want inbound file downloads restricted to allowlisted HTTPS Slack file hosts.

### Inbound Slack file downloads require HTTPS on an allowlisted Slack file host and reject HTML login pages

A private Slack file download is accepted only over HTTPS from `files.slack.com` or `files.slack-gov.com`, with a 2xx HTTP status, a byte length within the remaining byte budget, and without an unexpected `text/html` response page that indicates a missing `files:read` scope.

```quint
type SlackFileUrlCheck = {
  isHttps: bool,
  host: str,
  httpStatus: int,
  responseIsHtml: bool,
  expectsHtml: bool,
  byteLength: int,
  maxBytes: int
}

pure def slackFileHostTrusted(host: str): bool =
  host == "files.slack.com" or host == "files.slack-gov.com"

pure def slackFileDownloadAccepted(check: SlackFileUrlCheck): bool =
  check.isHttps and
  slackFileHostTrusted(check.host) and
  check.httpStatus >= 200 and
  check.httpStatus < 300 and
  (not(check.responseIsHtml) or check.expectsHtml) and
  check.byteLength >= 0 and
  check.maxBytes > 0 and
  check.byteLength <= check.maxBytes

pure val checkValues = Set(
  { isHttps: true, host: "files.slack.com", httpStatus: 200, responseIsHtml: false, expectsHtml: false, byteLength: 512, maxBytes: 1024 },
  { isHttps: true, host: "files.slack-gov.com", httpStatus: 200, responseIsHtml: true, expectsHtml: false, byteLength: 512, maxBytes: 1024 },
  { isHttps: false, host: "files.slack.com", httpStatus: 200, responseIsHtml: false, expectsHtml: false, byteLength: 512, maxBytes: 1024 },
  { isHttps: true, host: "evil.example", httpStatus: 200, responseIsHtml: false, expectsHtml: false, byteLength: 512, maxBytes: 1024 },
  { isHttps: true, host: "files.slack.com", httpStatus: 200, responseIsHtml: false, expectsHtml: false, byteLength: 2048, maxBytes: 1024 }
)

pure def lawUntrustedFileHostRejected(check: SlackFileUrlCheck): bool =
  not(slackFileHostTrusted(check.host)) implies not(slackFileDownloadAccepted(check))

pure def lawPlainHttpFileRejected(check: SlackFileUrlCheck): bool =
  not(check.isHttps) implies not(slackFileDownloadAccepted(check))

pure def lawHtmlLoginPageRejectedForNonHtml(check: SlackFileUrlCheck): bool =
  (check.responseIsHtml and not(check.expectsHtml)) implies not(slackFileDownloadAccepted(check))

pure def lawOversizedFileRejected(check: SlackFileUrlCheck): bool =
  (check.byteLength > check.maxBytes) implies not(slackFileDownloadAccepted(check))
```

### Webhook signature verification enforces timestamp freshness and bounded replay protection

A Slack webhook request is accepted only when its signature verified, its replay key is non-empty and not in the bounded recent-delivery ring, and its request timestamp lies within `maxWindowSec` of the current clock. Accepted deliveries record their replay key and evict the oldest key when the ring reaches `maxSeen`; rejected deliveries leave the seen ring untouched.

```quint
type SlackReplayGuard = {
  maxWindowSec: int,
  maxSeen: int,
  seenKeys: List[str],
  acceptedCount: int,
  rejectedCount: int
}

pure val initial: SlackReplayGuard = {
  maxWindowSec: 300,
  maxSeen: 3,
  seenKeys: List(),
  acceptedCount: 0,
  rejectedCount: 0
}

pure def slackTimestampFresh(nowSec: int, headerSec: int, maxWindowSec: int): bool =
  headerSec > 0 and nowSec >= 0 and maxWindowSec > 0 and
  (if (nowSec >= headerSec) (nowSec - headerSec <= maxWindowSec) else (headerSec - nowSec <= maxWindowSec))

pure def slackWebhookVerdict(g: SlackReplayGuard, nowSec: int, headerSec: int, sigValid: bool, replayKey: str): bool =
  sigValid and
  replayKey != "" and
  slackTimestampFresh(nowSec, headerSec, g.maxWindowSec) and
  not(g.seenKeys.includes(replayKey))

pure def canAcceptWebhook(g: SlackReplayGuard, nowSec: int, headerSec: int, sigValid: bool, replayKey: str): bool =
  slackWebhookVerdict(g, nowSec, headerSec, sigValid, replayKey)

pure def acceptWebhook(g: SlackReplayGuard, nowSec: int, headerSec: int, sigValid: bool, replayKey: str): SlackReplayGuard = {
  val trimmed = if (g.seenKeys.length() >= g.maxSeen and g.seenKeys.length() > 0) g.seenKeys.tail() else g.seenKeys
  {
    ...g,
    seenKeys: trimmed.append(replayKey),
    acceptedCount: g.acceptedCount + 1
  }
}

pure def canRejectWebhook(g: SlackReplayGuard, nowSec: int, headerSec: int, sigValid: bool, replayKey: str): bool =
  not(slackWebhookVerdict(g, nowSec, headerSec, sigValid, replayKey))

pure def rejectWebhook(g: SlackReplayGuard, nowSec: int, headerSec: int, sigValid: bool, replayKey: str): SlackReplayGuard = {
  ...g,
  rejectedCount: g.rejectedCount + 1
}

pure def canResetReplayGuard(g: SlackReplayGuard): bool =
  g.seenKeys.length() > 0

pure def resetReplayGuard(g: SlackReplayGuard): SlackReplayGuard = {
  ...g,
  seenKeys: List()
}

pure def alwaysReplayCountsValid(g: SlackReplayGuard): bool =
  g.maxWindowSec > 0 and g.maxSeen > 0 and g.acceptedCount >= 0 and g.rejectedCount >= 0

pure def alwaysSeenBounded(g: SlackReplayGuard): bool =
  g.seenKeys.length() <= g.maxSeen

pure def alwaysSeenNonEmptyKeys(g: SlackReplayGuard): bool =
  g.seenKeys.every(k => k != "")

pure def alwaysSeenKeysUnique(g: SlackReplayGuard): bool =
  g.seenKeys.every(k => g.seenKeys.select(x => x == k).length() == 1)

pure def stepReplayCountersMonotonic(before: SlackReplayGuard, after: SlackReplayGuard): bool =
  after.acceptedCount >= before.acceptedCount and
  after.rejectedCount >= before.rejectedCount and
  after.maxWindowSec == before.maxWindowSec and
  after.maxSeen == before.maxSeen

pure def sometimesWebhookAccepted(g: SlackReplayGuard): bool =
  g.acceptedCount >= 1

pure def sometimesWebhookRejected(g: SlackReplayGuard): bool =
  g.rejectedCount >= 1

pure def sometimesReplayWindowEvicted(g: SlackReplayGuard): bool =
  g.acceptedCount > g.maxSeen and g.seenKeys.length() == g.maxSeen

pure val nowSecValues = Set(1000, 1100)
pure val headerSecValues = Set(0, 500, 1000, 1050)
pure val replayKeyValues = Set("", "ev1", "ev2", "ev3", "ev4")
pure val eval_witness_sometimesWebhookAccepted = (
  ("acceptWebhook", 1000, 1000, true, "ev1")
)
pure val eval_witness_sometimesWebhookRejected = (
  ("rejectWebhook", 1000, 500, true, "ev1")
)
pure val eval_witness_sometimesReplayWindowEvicted = (
  ("acceptWebhook", 1000, 1000, true, "ev1"),
  ("acceptWebhook", 1000, 1000, true, "ev2"),
  ("acceptWebhook", 1000, 1000, true, "ev3"),
  ("acceptWebhook", 1000, 1000, true, "ev4")
)
```
