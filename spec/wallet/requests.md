# Wallet requests

A transfer is asked for before it is reviewed. The owner asks from the
wallet screen; the agent asks from a conversation. Either way the request
waits here until the owner opens its review and decides it. The agent's
wallet action is allowed in the general context as well as the wallet one,
so a question about the wallet needs no earlier wallet turn.

## Story: Let the agent ask, and decide myself

> As the owner, I want a transfer my agent proposes to wait for my own
> decision on the wallet screen, so that nothing said in a conversation
> can move my money.

### A request waits with the exact terms it was asked with

A request names the wallet family and exact chain, the resolved sender, the asset with
the symbol its chain gave when it was asked, the recipient and the amount
in the asset's own units, and the service its spend is scoped to. Before asking the desk, the shell chooses the original account for an omitted
sender and verifies that an explicitly requested sender is held by the
wallet, sending the resolved non-empty address; the desk model accepts both a
resolved address and the legacy `PrimaryAccount` form.
Earlier requests that kept no address still refer to the immutable original
account. Earlier requests that kept no chain can only be declined. A request's number
is issued once and never reused. The desk holds at most
eight waiting requests, of which the agent's are at most four, so an agent
cannot bury the owner's own. Waiting changes nothing about a request: the
review the owner later opens is of these terms and no others.

The desk is kept on the device under `requests`, and every write begins with the line `wallet-requests-v4`. A desk kept under the line `wallet-requests-v3`, from before services were kept, is read as it was, with every waiting request on the default service. A desk kept under the line `wallet-requests-v2`, from before chains were kept, is read as it was, with every waiting request on no recorded chain and on the default service. A desk kept without a line, from before senders were kept, is read the same way, with every waiting request also on the original account and on the default service. Either is rewritten under the current line when the desk next changes, and no waiting request is dropped on the way. Anything else kept there, another line, a `wallet-requests-v3` desk whose requests already record a service, a `wallet-requests-v2` desk whose requests already record a chain or lack a sender, an unmarked desk whose requests already identify a sender, chain or service, or text that is not a desk, is never read as a desk and never written over: the wallet opens as unavailable, holds no requests and offers no actions. A wallet from before the current line reads a desk under it the same way, so going back to it closes the wallet and loses no request.

```quint
import wallet as W from "./index"
type Asker = OwnerAsks | AgentAsks
type RequestAccount = PrimaryAccount | ExactAccount({ address: str })
type RequestChain = LegacyChain | RequestedChain({ chainId: str })
type TransferRequest = { id: int, family: W::WalletFamily, chain: RequestChain, sender: RequestAccount, assetId: str, symbol: str, recipient: str, amount: str, service: str, asker: Asker }
type Desk = { waiting: List[TransferRequest], issued: int }
pure val initial: Desk = { waiting: List(), issued: 0 }
pure val deskRoom = 8
pure val agentRoom = 4
pure def agentWaiting(d: Desk): int = d.waiting.select(request => request.asker == AgentAsks).length()
pure def isWaiting(d: Desk, id: int): bool = d.waiting.some(request => request.id == id)
pure def requestAccountValid(sender: RequestAccount): bool = match sender {
  | PrimaryAccount => true
  | ExactAccount(held) => held.address != ""
}
pure def requestAccount(sender: RequestAccount, primary: str): str = match sender {
  | PrimaryAccount => primary
  | ExactAccount(held) => held.address
}
pure def requestChainValid(chain: RequestChain): bool = match chain {
  | LegacyChain => true
  | RequestedChain(held) => held.chainId != ""
}
pure def canAsk(d: Desk, family: W::WalletFamily, chainId: str, sender: RequestAccount, assetId: str, symbol: str, recipient: str, amount: str, service: str, asker: Asker): bool =
  d.waiting.length() < deskRoom and (asker == OwnerAsks or agentWaiting(d) < agentRoom) and
    chainId != "" and requestAccountValid(sender) and assetId != "" and symbol != "" and recipient != "" and amount != "" and service != ""
pure def ask(d: Desk, family: W::WalletFamily, chainId: str, sender: RequestAccount, assetId: str, symbol: str, recipient: str, amount: str, service: str, asker: Asker): Desk =
  { waiting: d.waiting.append({ id: d.issued + 1, family: family, chain: RequestedChain({ chainId: chainId }), sender: sender, assetId: assetId, symbol: symbol, recipient: recipient, amount: amount, service: service, asker: asker }), issued: d.issued + 1 }
pure val chainIdValues = Set("", "1", "11155111")
pure val senderValues = Set(PrimaryAccount).union(Set(ExactAccount({ address: "" }))).union(Set(ExactAccount({ address: "0xC3" })))
pure val assetIdValues = Set("", "native")
pure val symbolValues = Set("", "ETH")
pure val recipientValues = Set("", "0xB2")
pure val amountValues = Set("", "1.5")
pure val serviceValues = Set("", "default", "paidapi")
pure val idValues = Set(0, 1, 2, 3)
pure def alwaysEveryWaitingRequestWasIssued(d: Desk): bool =
  d.issued >= 0 and d.waiting.every(request => request.id >= 1 and request.id <= d.issued)
pure def alwaysTheDeskHasRoomForEight(d: Desk): bool = d.waiting.length() <= deskRoom
pure def alwaysWaitingTermsAreComplete(d: Desk): bool =
  d.waiting.every(request => requestChainValid(request.chain) and requestAccountValid(request.sender) and request.assetId != "" and request.symbol != "" and request.recipient != "" and request.amount != "" and request.service != "")
pure def stepAWaitingRequestKeepsItsTerms(before: Desk, after: Desk): bool =
  before.waiting.every(request => not(isWaiting(after, request.id)) or after.waiting.includes(request))
pure def sometimesARequestWaits(d: Desk): bool = d.waiting.length() > 0
```

### A request can be reviewed only on the chain recorded when it was asked

A request from another chain or with no recorded chain still waits for the
owner to decline. It never becomes a review on the wallet's current chain.

```quint
pure val chainValues = Set(LegacyChain, RequestedChain({ chainId: "" }), RequestedChain({ chainId: "1" }), RequestedChain({ chainId: "11155111" }))
pure val activeChainValues = chainIdValues
pure def requestChainMatches(chain: RequestChain, activeChain: str): bool = match chain {
  | LegacyChain => false
  | RequestedChain(held) => held.chainId != "" and held.chainId == activeChain
}
pure def lawUnknownOrDifferentChainCannotReview(chain: RequestChain, activeChain: str): bool =
  (chain == LegacyChain or chain != RequestedChain({ chainId: activeChain })) implies not(requestChainMatches(chain, activeChain))
```

### Only the owner's decision takes a request off the desk

The owner approves in the authenticated wallet review of that request, and
declines there or straight from the desk, so a request that cannot be
reviewed never has to wait for ever. An approval leaves the desk only once
its operation holds a signing reservation, so a request is never lost
between the desk and the journal.
The agent can ask and can read what waits; it cannot approve, decline or
withdraw, and no conversation turn decides a request.

```quint
pure def canDecideRequest(d: Desk, id: int, ownerDecided: bool): bool = ownerDecided and isWaiting(d, id)
pure def decideRequest(d: Desk, id: int, ownerDecided: bool): Desk = { ...d, waiting: d.waiting.select(request => request.id != id) }
pure def stepOnlyADecisionRemovesARequest(before: Desk, via: str, after: Desk): bool =
  before.waiting.every(request => isWaiting(after, request.id) or via == "decideRequest")
pure def stepNumbersAreNeverReused(before: Desk, after: Desk): bool = after.issued >= before.issued
pure def sometimesADecidedRequestLeaves(d: Desk): bool = d.issued > 0 and d.waiting.length() == 0
pure val eval_witness_sometimesADecidedRequestLeaves = (("ask", W::EvmWallet, "1", ExactAccount({ address: "0xC3" }), "native", "ETH", "0xB2", "1.5", "default", OwnerAsks), ("decideRequest", 1, true))
```

### WALLET reads the owner's wallet and asks for a transfer

`WALLET` is offered in the wallet, finance, crypto and general contexts to the owner,
and its handler serves the configured owner alone. It lists the accounts,
reads the holdings, quotes a transfer, lists what waits on the desk, lists
past transfers, or checks one transfer's outcome by its intent, and none of
these changes anything. Asking for a transfer puts it on the desk as the
agent's request, and the desk keeps it. A quote and a request name the chain
family, the recipient and the amount, and the token where it is not the
native coin.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
type WalletChain = Evm | Solana
type WalletActionInput = Accounts | Holdings | Quote({ chain: WalletChain, token: O::MaybeText, amount: str, recipient: str })
  | Request({ chain: WalletChain, token: O::MaybeText, amount: str, recipient: str }) | Requests | Activity | Reconcile({ intentId: str })
pure val walletAction: Action = { name: "WALLET", contexts: Set(C::Wallet, C::Finance, C::Crypto, C::General), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [
  { name: "wallet.request", on: "Request", resource: "wallet.request", binding: Step("ask"), commit: Durable } ] }
```
