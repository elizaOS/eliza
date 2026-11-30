# Wallet requests

A transfer is asked for before it is reviewed. The owner asks from the
wallet screen; the agent asks from a conversation. Either way the request
waits here until the owner opens its review and decides it.

## Story: Let the agent ask, and decide myself

> As the owner, I want a transfer my agent proposes to wait for my own
> decision on the wallet screen, so that nothing said in a conversation
> can move my money.

### A request waits with the exact terms it was asked with

A request names the wallet family, the resolved sender, the asset with
the symbol its chain gave when it was asked, the recipient and the amount
in the asset's own units. Before asking the desk, the shell chooses the
original account for an omitted sender and verifies that an explicitly
requested sender is held by the wallet. The desk accepts the resolved
non-empty address.
Earlier requests that kept no address still refer to the immutable original
account and keep their existing operation identities. A request's number
is issued once and never reused. The desk holds at most
eight waiting requests, of which the agent's are at most four, so an agent
cannot bury the owner's own. Waiting changes nothing about a request: the
review the owner later opens is of these terms and no others.

The desk is kept on the device under `requests`, and every write begins with the line `wallet-requests-v2`. A desk kept without that line, from before senders were kept, is read as it was, with every waiting request on the original account, and the line is added when the desk next changes. Anything else kept there, another line or text that is not a desk, is never read as a desk and never written over: the wallet opens as unavailable, holds no requests and offers no actions. A wallet from before this line reads a marked desk the same way, so going back to it closes the wallet and loses no request.

```quint
import wallet as W from "./index"
type Asker = OwnerAsks | AgentAsks
type RequestAccount = PrimaryAccount | ExactAccount({ address: str })
type TransferRequest = { id: int, family: W::WalletFamily, sender: RequestAccount, assetId: str, symbol: str, recipient: str, amount: str, asker: Asker }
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
pure def canAsk(d: Desk, family: W::WalletFamily, sender: RequestAccount, assetId: str, symbol: str, recipient: str, amount: str, asker: Asker): bool =
  d.waiting.length() < deskRoom and (asker == OwnerAsks or agentWaiting(d) < agentRoom) and
    requestAccountValid(sender) and assetId != "" and symbol != "" and recipient != "" and amount != ""
pure def ask(d: Desk, family: W::WalletFamily, sender: RequestAccount, assetId: str, symbol: str, recipient: str, amount: str, asker: Asker): Desk =
  { waiting: d.waiting.append({ id: d.issued + 1, family: family, sender: sender, assetId: assetId, symbol: symbol, recipient: recipient, amount: amount, asker: asker }), issued: d.issued + 1 }
pure val senderValues = Set(PrimaryAccount).union(Set(ExactAccount({ address: "" }))).union(Set(ExactAccount({ address: "0xC3" })))
pure val assetIdValues = Set("", "native")
pure val symbolValues = Set("", "ETH")
pure val recipientValues = Set("", "0xB2")
pure val amountValues = Set("", "1.5")
pure val idValues = Set(0, 1, 2, 3)
pure def alwaysEveryWaitingRequestWasIssued(d: Desk): bool =
  d.issued >= 0 and d.waiting.every(request => request.id >= 1 and request.id <= d.issued)
pure def alwaysTheDeskHasRoomForEight(d: Desk): bool = d.waiting.length() <= deskRoom
pure def alwaysWaitingTermsAreComplete(d: Desk): bool =
  d.waiting.every(request => requestAccountValid(request.sender) and request.assetId != "" and request.symbol != "" and request.recipient != "" and request.amount != "")
pure def stepAWaitingRequestKeepsItsTerms(before: Desk, after: Desk): bool =
  before.waiting.every(request => not(isWaiting(after, request.id)) or after.waiting.includes(request))
pure def sometimesARequestWaits(d: Desk): bool = d.waiting.length() > 0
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
pure val eval_witness_sometimesADecidedRequestLeaves = (("ask", W::EvmWallet, ExactAccount({ address: "0xC3" }), "native", "ETH", "0xB2", "1.5", OwnerAsks), ("decideRequest", 1, true))
```
