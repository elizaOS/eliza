# GitHub

The connected GitHub account supplies pull requests, inbox notifications and issue operations. It may be the owner's selected account or the agent's selected account. This specification follows the promoted `GITHUB` actions in `plugins/plugin-github/src/actions/` on `develop` at `51aad7ee8a82e1b8e6fa1908ed76d0c344c75d55`. See also [device sign-in](./deviceFlow.md).

## Story: List pull requests and triage notifications under the selected account

> As an owner, I want to read the pull requests and notifications available to the account I selected.

### Pull request listing requires an explicit repository or author, and me uses the selected account's login

Repository components and login names come from the GitHub boundary parser, which reads the operation and the pull request state without surrounding space or letter case. When the owner names both a repository and an author, both apply. Notification triage requests the selected account's own notifications without obtaining mutation authority.

```quint
type GitHubPrState = OpenPrs | ClosedPrs | AllPrs
type GitHubRead = ListPrs({ repoOwner: str, repoName: str, author: str, prState: GitHubPrState }) | TriageNotifications
pure def validGitHubRead(query: GitHubRead, accountLogin: str): bool = accountLogin != "" and (match query {
  | ListPrs(q) => ((q.repoOwner != "") == (q.repoName != "")) and (q.repoOwner != "" or q.author != "")
  | TriageNotifications => true
})
pure def effectiveGitHubAuthor(author: str, accountLogin: str): str = if (author == "@me") accountLogin else author
pure def lawMeIsSelectedGitHubAccount(accountLogin: str): bool = effectiveGitHubAuthor("@me", accountLogin) == accountLogin
```

### Only the configured owner may read from their personal GitHub account

Notification triage uses the personal account unless the caller selects the
agent account. The adapter checks the configured owner before it reads the
personal token or calls GitHub. Members can still read from the agent account.

```quint
pure def githubReadAccountAdmitted(personalAccount: bool, configuredOwner: bool): bool =
  not(personalAccount) or configuredOwner
```

### A personal access token leaves only to its GitHub API authorization and credential fingerprint

`GITHUB_USER_PAT` and `GITHUB_AGENT_PAT` are secret settings the plugin owns.
The runtime never reads either as text; the action takes the selected
account's token in through `SecretGitHubToken` and lets it out only as the
bearer of the GitHub API request it makes as that account, through
`declassifyToGitHubAuthorization`, and to the SHA-256 digest that binds a
reviewed operation to the credential it was previewed under, through
`declassifyToGitHubCredentialFingerprint`.

```quint
import setting.* from "../kinds/setting"
type SecretGitHubToken = str
pure val githubUserPat: Setting = { key: "GITHUB_USER_PAT", aliases: [], secret: true, fromProcess: false }
pure val githubAgentPat: Setting = { key: "GITHUB_AGENT_PAT", aliases: [], secret: true, fromProcess: false }
pure def declassifyToGitHubAuthorization(t: SecretGitHubToken): str = t
pure def declassifyToGitHubCredentialFingerprint(t: SecretGitHubToken): str = t
```

## Story: Review the exact GitHub operation before it changes a repository

> As an owner, I want to review the issue or pull request operation with its account and exact target before it is sent.

### Each GitHub mutation requires the fields appropriate to its operation

A new issue needs a title, and any labels or assignees it names must be
non-empty. Existing issue operations need a positive issue number, and a
pull request review needs a positive pull request number. Assign and label
need at least one name, each non-empty, and commenting needs a body, as
does a comment or change-request review. A pull request review binds its
approval, change request or comment event; the boundary parser reads the
operation and review action without surrounding space or letter case,
and `request_changes` names the change request as `request-changes` does.
The selected account, credential epoch, repository and request identifier
travel with the complete operation.

```quint
type GitHubReviewKind = ApproveReview | RequestChanges | ReviewComment
type GitHubMutation = CreateIssue({ title: str, body: str, labels: List[str], assignees: List[str] }) | AssignIssue({ issue: int, assignees: List[str] }) | CloseIssue({ issue: int }) | ReopenIssue({ issue: int }) | CommentIssue({ issue: int, body: str }) | LabelIssue({ issue: int, labels: List[str] }) | ReviewPr({ pullRequest: int, reviewKind: GitHubReviewKind, reviewBody: str })
type GitHubRequest = { requestId: str, accountId: str, credentialEpoch: int, repoOwner: str, repoName: str, mutation: GitHubMutation }
pure def githubNamesPresent(names: List[str]): bool = names.every(name => name != "")
pure def validGitHubMutation(mutation: GitHubMutation): bool = match mutation {
  | CreateIssue(p) => p.title != "" and githubNamesPresent(p.labels) and githubNamesPresent(p.assignees)
  | AssignIssue(p) => p.issue > 0 and p.assignees.length() > 0 and githubNamesPresent(p.assignees)
  | CloseIssue(p) => p.issue > 0
  | ReopenIssue(p) => p.issue > 0
  | CommentIssue(p) => p.issue > 0 and p.body != ""
  | LabelIssue(p) => p.issue > 0 and p.labels.length() > 0 and githubNamesPresent(p.labels)
  | ReviewPr(p) => p.pullRequest > 0 and (p.reviewKind == ApproveReview or p.reviewBody != "")
}
pure def validGitHubRequest(proposal: GitHubRequest): bool = proposal.requestId != "" and proposal.accountId != "" and proposal.credentialEpoch > 0 and proposal.repoOwner != "" and proposal.repoName != "" and validGitHubMutation(proposal.mutation)
```

### Only the owner may approve the exact preview while the captured account is current

The configured owner's reply must match the preview's account, credential,
repository and operation. A decline or changed credential ends that
approval. The adapter resolves the account's configured credential and
checks its fingerprint wherever the model checks the credential epoch. It
atomically reserves the original preview's request identifier in durable
storage before sending, so multiple replies to that preview cannot dispatch
twice. An ambiguous outcome keeps its reservation. The model allows a
matching provider receipt to settle it without authorizing a resend.

```quint
type GitHubCaller = GitHubOwner | GitHubAdapter | GitHubExternal
type GitHubPhase = GitHubIdle | GitHubReview | GitHubApproved | GitHubReserved | GitHubUnknown | GitHubApplied | GitHubRefused
type GitHubOperation = { proposal: GitHubRequest, phase: GitHubPhase, receiptId: str, lastEpoch: int, dispatchCount: int }
type GitHubEffect = SendGitHubMutation({ request: GitHubRequest })
type GitHubStep = { state: GitHubOperation, out: List[GitHubEffect] }
pure val sampleRequest: GitHubRequest = { requestId: "git-1", accountId: "account", credentialEpoch: 1, repoOwner: "octo", repoName: "projects", mutation: CommentIssue({ issue: 3, body: "comment" }) }
pure val initial: GitHubOperation = { proposal: { ...sampleRequest, requestId: "", accountId: "", credentialEpoch: 0 }, phase: GitHubIdle, receiptId: "", lastEpoch: 0, dispatchCount: 0 }
pure val proposalValues = Set(sampleRequest, { ...sampleRequest, mutation: CloseIssue({ issue: 3 }) }, { ...sampleRequest, credentialEpoch: 2 }, { ...sampleRequest, repoOwner: "" })
pure val activeEpochValues = Set(0, 1, 2)
pure def canPreviewGitHub(s: GitHubOperation, by: GitHubCaller, proposal: GitHubRequest): bool = by == GitHubAdapter and s.phase == GitHubIdle and validGitHubRequest(proposal)
pure def previewGitHub(s: GitHubOperation, by: GitHubCaller, proposal: GitHubRequest): GitHubOperation = { ...s, proposal: proposal, phase: GitHubReview, lastEpoch: proposal.credentialEpoch }
pure def canDecideGitHub(s: GitHubOperation, by: GitHubCaller, proposal: GitHubRequest, approve: bool, activeEpoch: int): bool = by == GitHubOwner and s.phase == GitHubReview and s.proposal == proposal
pure def decideGitHub(s: GitHubOperation, by: GitHubCaller, proposal: GitHubRequest, approve: bool, activeEpoch: int): GitHubOperation = { ...s, phase: if (approve and activeEpoch == proposal.credentialEpoch) GitHubApproved else GitHubRefused }
pure def canReserveGitHub(s: GitHubOperation, by: GitHubCaller, activeEpoch: int): bool = by == GitHubAdapter and s.phase == GitHubApproved and activeEpoch == s.lastEpoch
pure def reserveGitHub(s: GitHubOperation, by: GitHubCaller, activeEpoch: int): GitHubOperation = { ...s, phase: GitHubReserved }
pure def canDispatchGitHub(s: GitHubOperation, by: GitHubCaller, activeEpoch: int): bool = by == GitHubAdapter and s.phase == GitHubReserved and activeEpoch == s.lastEpoch and s.dispatchCount == 0
pure def dispatchGitHub(s: GitHubOperation, by: GitHubCaller, activeEpoch: int): GitHubStep = { state: { ...s, phase: GitHubUnknown, dispatchCount: 1 }, out: List(SendGitHubMutation({ request: s.proposal })) }
pure def canRetireGitHub(s: GitHubOperation, by: GitHubCaller, activeEpoch: int): bool = by == GitHubAdapter and (s.phase == GitHubReview or s.phase == GitHubApproved or s.phase == GitHubReserved) and activeEpoch != s.lastEpoch
pure def retireGitHub(s: GitHubOperation, by: GitHubCaller, activeEpoch: int): GitHubOperation = { ...s, phase: GitHubRefused }
pure def stepGitHubDispatchHasReservation(before: GitHubOperation, after: GitHubOperation, out: List[GitHubEffect]): bool = out.length() > 0 implies (before.phase == GitHubReserved and before.dispatchCount == 0 and out == List(SendGitHubMutation({ request: before.proposal })) and after.dispatchCount == 1)
pure def alwaysGitHubHasAtMostOneDispatch(s: GitHubOperation): bool = s.dispatchCount >= 0 and s.dispatchCount <= 1
```

### A GitHub completion applies only to the dispatched request and uses the provider's receipt

Only the adapter reports completion. It must carry the same request,
account, credential epoch, target and operation. The adapter observes a
provider rejection when a client-error response carries GitHub's request ID.
That response confirms the request was sent, and the adapter files its send
receipt. A transport failure gives no such confirmation.
A successful provider reply need not have applied every requested label or
assignee. The reported omissions are the difference between the requested
and provider-observed names; the adapter compares those names without letter
case.

```quint
type GitHubObservation = GitHubSuccess({ providerReceipt: str }) | GitHubRejection({ providerReceipt: str })
pure val observationValues = Set(GitHubSuccess({ providerReceipt: "provider-123" }), GitHubRejection({ providerReceipt: "provider-reject" }), GitHubSuccess({ providerReceipt: "" }))
pure def githubReceipt(observation: GitHubObservation): str = match observation {
  | GitHubSuccess(r) => r.providerReceipt
  | GitHubRejection(r) => r.providerReceipt
}
pure def canObserveGitHub(s: GitHubOperation, by: GitHubCaller, proposal: GitHubRequest, observation: GitHubObservation): bool = by == GitHubAdapter and s.phase == GitHubUnknown and s.proposal == proposal and githubReceipt(observation) != ""
pure def observeGitHub(s: GitHubOperation, by: GitHubCaller, proposal: GitHubRequest, observation: GitHubObservation): GitHubOperation = {
  val nextPhase = match observation { | GitHubSuccess(_) => GitHubApplied | GitHubRejection(_) => GitHubRefused }
  { ...s, phase: nextPhase, receiptId: githubReceipt(observation) }
}
pure def githubMissingNames(requested: List[str], observed: List[str]): List[str] = requested.select(name => not(observed.includes(name)))
pure def lawGitHubOmissionsWereRequested(requested: List[str], observed: List[str]): bool = githubMissingNames(requested, observed).every(name => requested.includes(name) and not(observed.includes(name)))
pure def alwaysGitHubSuccessHasReceipt(s: GitHubOperation): bool = s.phase == GitHubApplied implies (s.dispatchCount == 1 and s.receiptId != "")
pure def alwaysGitHubUnknownHasDispatch(s: GitHubOperation): bool = s.phase == GitHubUnknown implies s.dispatchCount == 1
pure def sometimesGitHubDelivered(s: GitHubOperation): bool = s.phase == GitHubApplied
pure val eval_witness_sometimesGitHubDelivered = (("previewGitHub", GitHubAdapter, sampleRequest), ("decideGitHub", GitHubOwner, sampleRequest, true, 1), ("reserveGitHub", GitHubAdapter, 1), ("dispatchGitHub", GitHubAdapter, 1), ("observeGitHub", GitHubAdapter, sampleRequest, GitHubSuccess({ providerReceipt: "provider-123" })))
```

## Story: Ask the agent to work on GitHub

> As the owner, I want one GitHub tool the agent calls for me, so that it lists
> and triages under the account I choose and changes a repository only after
> I approve the exact change.

### GITHUB reads under the chosen account and changes a repository only once the owner approves

`GITHUB` is offered in the general context to members, administrators and the
owner. It lists pull requests of a repository or author and triages notifications
under the selected account (the agent's by default, the user's for notifications).
Personal reads require the configured owner. Reviewing a pull request or creating,
assigning, closing, reopening, commenting on or labeling an issue also requires
the configured owner. The owner approves the exact preview as `GitHubOwner`,
and `GitHubAdapter` files the change from the matching accepted provider response.
List and triage requests make no repository changes.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
type GitHubListedState = Open | Closed | All
type MaybeListedState = NoListedState | SomeListedState({ given: GitHubListedState })
type GitHubAccountKind = UserAccount | AgentAccount
type MaybeAccountKind = NoAccountKind | SomeAccountKind({ given: GitHubAccountKind })
type MaybeNames = NoNames | SomeNames({ given: List[str] })
type GithubActionInput = PrList({ repo: O::MaybeText, author: O::MaybeText, state: MaybeListedState, account: MaybeAccountKind })
  | PrReview({ repo: str, number: int, reviewAction: GitHubReviewKind, body: O::MaybeText, account: MaybeAccountKind })
  | IssueCreate({ repo: str, title: str, body: O::MaybeText, labels: MaybeNames, assignees: MaybeNames, account: MaybeAccountKind })
  | IssueAssign({ repo: str, number: int, assignees: List[str], account: MaybeAccountKind })
  | IssueClose({ repo: str, number: int, account: MaybeAccountKind })
  | IssueReopen({ repo: str, number: int, account: MaybeAccountKind })
  | IssueComment({ repo: str, number: int, body: str, account: MaybeAccountKind })
  | IssueLabel({ repo: str, number: int, labels: List[str], account: MaybeAccountKind })
  | NotificationTriage({ account: MaybeAccountKind })
pure val githubAction: Action = { name: "GITHUB", contexts: Set(C::General), ownContexts: Set(), role: Z::User,
  via: Z::gateRoles.mapBy(r => if (r == Z::Guest) senderName(GitHubExternal) else senderName(GitHubAdapter)), machine: reflected, effects: [
    { name: "github.pr_review", on: "PrReview", resource: "github.pull_request", binding: Step("observeGitHub"), commit: ProviderAccepted },
    { name: "github.issue_create", on: "IssueCreate", resource: "github.issue", binding: Step("observeGitHub"), commit: ProviderAccepted },
    { name: "github.issue_assign", on: "IssueAssign", resource: "github.issue", binding: Step("observeGitHub"), commit: ProviderAccepted },
    { name: "github.issue_close", on: "IssueClose", resource: "github.issue", binding: Step("observeGitHub"), commit: ProviderAccepted },
    { name: "github.issue_reopen", on: "IssueReopen", resource: "github.issue", binding: Step("observeGitHub"), commit: ProviderAccepted },
    { name: "github.issue_comment", on: "IssueComment", resource: "github.issue", binding: Step("observeGitHub"), commit: ProviderAccepted },
    { name: "github.issue_label", on: "IssueLabel", resource: "github.issue", binding: Step("observeGitHub"), commit: ProviderAccepted } ] }
```

### GITHUB_ACCOUNT_STATUS reports connection and device sign-in state to the owner alone

`GITHUB_ACCOUNT_STATUS` is offered in the general context to the owner alone and
never discloses a token or device code. It reports whether the personal and agent
GitHub accounts are connected, whether device sign-in is configured, and the
public state of any active device sign-in flow for this agent.

```quint
pure val githubAccountStatusProvider: Provider = { name: "GITHUB_ACCOUNT_STATUS", contexts: Set(C::General), ownContexts: Set(), role: Z::Owner, ownerOnly: true }
```
