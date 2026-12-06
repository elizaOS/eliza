# Eliza Cloud plugin

An on-device plugin binds its model handlers and account information
to the canonical [Cloud service](../cloud/) and the currently signed-in
owner. The cloud owns account standing, funding, model execution, and
usage settlement. The client owns transport readiness and the presentation
of account and funding outcomes.

## Story: See which configured Cloud models can answer my request

> As the owner, I want the plugin to identify a retired model setting
> without treating a missing or unreachable catalog as permanent removal.

### The model request and readiness lookup use the same configured identity

Resolve a Cloud-specific override before a generic override, then the
service default. Return the source of that identity for diagnostics.
The catalog decoder normalizes listed IDs and qualified aliases before
presenting model IDs to the model. It does not run inference to check
readiness.

```quint
type CloudOverrideSource = CloudSetting | GenericSetting | CloudDefault
type EffectiveCloudModel = { modelId: str, suppliedBy: CloudOverrideSource }
pure def effectiveCloudModel(cloudOverride: str, genericOverride: str, serviceDefault: str): EffectiveCloudModel =
  if (cloudOverride != "") { modelId: cloudOverride, suppliedBy: CloudSetting }
  else if (genericOverride != "") { modelId: genericOverride, suppliedBy: GenericSetting }
  else { modelId: serviceDefault, suppliedBy: CloudDefault }
pure def lawCloudSpecificSettingWins(cloudOverride: str, genericOverride: str, serviceDefault: str): bool =
  cloudOverride != "" implies effectiveCloudModel(cloudOverride, genericOverride, serviceDefault).modelId == cloudOverride
```

### Only a loaded nonempty catalog establishes a missing model

An unavailable, empty, or not-yet-loaded snapshot leaves readiness
unknown. On a known snapshot, identify whether the effective small
model, large model, or both are absent.

```quint
type CatalogState = CatalogNotLoaded | CatalogUnavailable | CatalogSnapshot
type TextReadiness = UnknownTextModels | TextModelsAvailable | SmallUnavailable | LargeUnavailable | BothUnavailable
pure def cloudTextReadiness(catalog: CatalogState, identifiers: List[str], smallId: str, largeId: str): TextReadiness =
  if (catalog != CatalogSnapshot or identifiers.length() == 0) UnknownTextModels
  else if (identifiers.includes(smallId)) { if (identifiers.includes(largeId)) TextModelsAvailable else LargeUnavailable }
  else if (identifiers.includes(largeId)) SmallUnavailable
  else BothUnavailable
pure def lawEmptyCatalogIsUnknown(catalog: CatalogState, smallId: str, largeId: str): bool =
  cloudTextReadiness(catalog, List(), smallId, largeId) == UnknownTextModels
```

## Story: Read account state and use Cloud under my current connection

> As the owner, I want account status, funding and model calls for my own
> connected account, with a stale response ignored after I reconnect.

### Credential authority binds the exact owner and service origin

Credentials remain in the canonical Cloud client's custody. The shell
validates configured Cloud origins and the identity of authenticated
connections. Account, credit and remote-operation replies accepted here
must match the current account, origin and connection epoch. Logging out
clears displayed data.

```quint
type CloudLink = { accountId: str, originId: str, epoch: int }
type CloudObservation = ProfileSummary | CreditSummary | AccountKeys | AgentInventory
type CloudView = { link: CloudLink, profileReady: bool, creditsReady: bool, keysReady: bool, inventoryReady: bool }
pure val emptyCloudLink: CloudLink = { accountId: "", originId: "", epoch: 0 }
pure val initial: CloudView = { link: emptyCloudLink, profileReady: false, creditsReady: false, keysReady: false, inventoryReady: false }
pure def canAttachCloud(s: CloudView, accountId: str, originId: str, epoch: int, originAllowed: bool): bool =
  accountId != "" and originId != "" and epoch > s.link.epoch and originAllowed
pure def attachCloud(s: CloudView, accountId: str, originId: str, epoch: int, originAllowed: bool): CloudView =
  { ...initial, link: { accountId: accountId, originId: originId, epoch: epoch } }
pure def canDetachCloud(s: CloudView): bool = s.link.accountId != ""
pure def detachCloud(s: CloudView): CloudView =
  { ...initial, link: { ...emptyCloudLink, epoch: s.link.epoch } }
pure def canObserveCloud(s: CloudView, accountId: str, originId: str, epoch: int): bool =
  s.link.accountId != "" and s.link.accountId == accountId and s.link.originId == originId and s.link.epoch == epoch
pure def observeCloud(s: CloudView, accountId: str, originId: str, epoch: int, observation: CloudObservation): CloudView =
  match observation {
    | ProfileSummary => { ...s, profileReady: true }
    | CreditSummary => { ...s, creditsReady: true }
    | AccountKeys => { ...s, keysReady: true }
    | AgentInventory => { ...s, inventoryReady: true }
  }
pure def alwaysSignedOutCloudHasNoObservations(s: CloudView): bool =
  s.link.accountId == "" implies not(s.profileReady or s.creditsReady or s.keysReady or s.inventoryReady)
pure def stepCloudEpochNeverRewinds(before: CloudView, after: CloudView): bool = before.link.epoch <= after.link.epoch
pure def sometimesCloudCreditVisible(s: CloudView): bool = s.creditsReady
pure val eval_witness_sometimesCloudCreditVisible = (("attachCloud", "owner", "cloud", 1, true), ("observeCloud", "owner", "cloud", 1, CreditSummary))
pure val accountIdValues = Set("", "owner", "other")
pure val originIdValues = Set("", "cloud", "outside")
```

### CLOUD_ACCOUNT_STATUS shows my Cloud funding and model availability

`CLOUD_ACCOUNT_STATUS` is offered in the general context to members, and its
handler answers the configured owner alone. It takes nothing, reads the
account, its funding and the model catalog through the current connection,
and files nothing.

```quint
import agent.* from "../kinds/agent"
type CloudAccountStatusInput = | ShowAccountStatus
pure val cloudAccountStatus: Action = { name: "CLOUD_ACCOUNT_STATUS", contexts: Set(C::General), ownContexts: Set(), role: Z::User, via: Map(), machine: reflected, effects: [] }
```

### Whether Cloud is connected is offered to anyone in the general context

The `cloud-status` provider says whether the agent has an authenticated Cloud
link, and nothing of the account, so it is offered to guests in the general
context.

```quint
pure val cloudStatusProvider: Provider = { name: "cloud-status", contexts: Set(C::General), ownContexts: Set(), role: Z::Guest, ownerOnly: false }
```

### Funding links are scoped to the current account and approved destination

The UI may display balance, account status, and provider funding options.
Checkout helpers return only a parsed secure destination for the account's
bound checkout. An expired connection cannot open it. The client presents
the exact quote and delegates funding to Cloud.

```quint
pure def mayOpenCloudFunding(link: CloudLink, boundAccount: str, checkedOrigin: str, suppliedEpoch: int, secureCheckout: bool): bool =
  link.accountId != "" and link.accountId == boundAccount and link.originId == checkedOrigin and
    link.epoch == suppliedEpoch and secureCheckout
pure val linkValues: Set[CloudLink] = Set(
  emptyCloudLink,
  { accountId: "owner", originId: "cloud", epoch: 1 },
  { accountId: "other", originId: "cloud", epoch: 3 })
pure val boundAccountValues = Set("", "owner", "other")
pure val checkedOriginValues = Set("", "cloud", "outside")
pure def lawExpiredCloudFundingRefuses(link: CloudLink, boundAccount: str, checkedOrigin: str, suppliedEpoch: int, secureCheckout: bool): bool =
  suppliedEpoch != link.epoch implies not(mayOpenCloudFunding(link, boundAccount, checkedOrigin, suppliedEpoch, secureCheckout))
```

### An Eliza Cloud API key leaves only to Cloud authorization and credential fingerprinting

`ELIZAOS_CLOUD_API_KEY` and `ELIZAOS_CLOUD_EMBEDDING_API_KEY` are secret
settings the plugin owns. The runtime never reads either as text; the shell
reads them through `SecretElizaCloudKey` and lets them out only as the bearer
of authenticated Cloud API requests through `declassifyToElizaCloudAuthorization`
and to the SHA-256 digest that detects credential rotation through
`declassifyToElizaCloudFingerprint`.

```quint
import setting.* from "../kinds/setting"
type SecretElizaCloudKey = str
pure val elizaCloudApiKey: Setting = { key: "ELIZAOS_CLOUD_API_KEY", aliases: [], secret: true, fromProcess: true }
pure val elizaCloudEmbeddingApiKey: Setting = { key: "ELIZAOS_CLOUD_EMBEDDING_API_KEY", aliases: [], secret: true, fromProcess: true }
pure def declassifyToElizaCloudAuthorization(k: SecretElizaCloudKey): str = k
pure def declassifyToElizaCloudFingerprint(k: SecretElizaCloudKey): str = k
```

### The Eliza Cloud service tracks connection state under eliza_cloud

The `eliza_cloud` service owns the persistent `CloudView` machine for the
agent runtime. Callers reach it through its typed service key to attach or
detach a Cloud connection, record verified observations, inspect the current
connection view, or validate a bound checkout destination.

```quint
import service.* from "../kinds/service"
pure val elizaCloudService: Service = { key: "eliza_cloud", allowsMultiple: false, drives: Map("attach" -> "attachCloud", "detach" -> "detachCloud", "observe" -> "observeCloud"), reads: Set("currentView", "resolveFundingUrl"), machine: reflected }
```
