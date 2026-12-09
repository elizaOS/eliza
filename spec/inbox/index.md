# Inbox

The inbox package reads the owner's mailbox, keeps drafts recoverable,
and turns one reviewed draft into at most one provider request. Cached
reads never grant provider access. Background notices tell the owner
that mail arrived and open only the mail they were about. Managed
accounts reach the provider through the Cloud's
managed Gmail [read](../cloud/index.md#an-approved-connection-grants-the-owner-only-the-selected-reads) and
[operations](../cloud/index.md#managed-mail-dispatch-requires-separate-consent-and-explicit-approval) routes.
On a device, the Inbox screen's own machines keep the list, the
message open, the composer, its shelf and the operations the owner
reviews; they take over what the mailbox library's drafts and operation
journal kept before, once.

| Area | Specifications |
| --- | --- |
| Access | [Incremental Gmail grants](./grants.md), [mail failures and disconnect](./failures.md) |
| Reading | [Mailbox reads and caches](./reads.md), [managed inbox read](./managedRead.md), [read state](./readState.md), [inert display](./display.md) |
| Writing | [Drafts and provider review](./drafts.md), [outgoing mail and its review](./outgoing.md), [hand-offs with the agent](./handoff.md) |
| Triage | [Inbox triage queue and classification](./triage.md), [email unsubscribe and SSRF safety](./unsubscribe.md) |
| Notices | [Background notices](./backgroundNotices.md) |
| On a device | [The Inbox screen](./screen/index.md), [Gmail access](./screen/access.md), [a message](./screen/message.md), [drafts](./screen/drafts.md), [one draft](./screen/letter.md), [the shelf](./screen/shelf.md), [adding to a draft](./screen/adding.md), [text offered into an email](./screen/suggestion.md), [operations](./screen/sending.md), [marking](./screen/marking.md), [notices](./screen/notices.md) |
| Shared components | [read](../core/read.md), [attempt](../core/attempt.md), [undo](../core/undo.md), [draft](../core/draft.md), [review](../core/review.md), [permission](../core/permission.md) |
