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
in the asset's own units. Before asking the desk, the shell chooses the original account for an omitted
sender and verifies that an explicitly requested sender is held by the
wallet, sending the resolved non-empty address; the desk model accepts both a
resolved address and the legacy `PrimaryAccount` form.
Earlier requests that kept no address still refer to the immutable original
account. Earlier requests that kept no chain can only be declined. A request's number
is issued once and never reused. The desk holds at most
eight waiting requests, of which the agent's are at most four, so an agent
cannot bury the owner's own. Waiting changes nothing about a request: the
review the owner later opens is of these terms and no others.

The desk is kept on the device under `requests`, and every write begins with the line `wallet-requests-v3`. A desk kept under the line `wallet-requests-v2`, from before chains were kept, is read as it was, with every waiting request on no recorded chain. A desk kept without a line, from before senders were kept, is read the same way, with every waiting request also on the original account. Either is rewritten under the current line when the desk next changes, and no waiting request is dropped on the way. Anything else kept there, another line, a `wallet-requests-v2` desk whose requests already record a chain or lack a sender, an unmarked desk whose requests already identify a sender or chain, or text that is not a desk, is never read as a desk and never written over: the wallet opens as unavailable, holds no requests and offers no actions. A wallet from before the current line reads a desk under it the same way, so going back to it closes the wallet and loses no request.

```quint
import wallet as W from "./index"
type Asker = OwnerAsks | AgentAsks
type RequestAccount = PrimaryAccount | ExactAccount({ address: str })
type RequestChain = LegacyChain | RequestedChain({ chainId: str })
type TransferRequest = { id: int, family: W::WalletFamily, chain: RequestChain, sender: RequestAccount, assetId: str, symbol: str, recipient: str, amount: str, asker: Asker }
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
pure def canAsk(d: Desk, family: W::WalletFamily, chainId: str, sender: RequestAccount, assetId: str, symbol: str, recipient: str, amount: str, asker: Asker): bool =
  d.waiting.length() < deskRoom and (asker == OwnerAsks or agentWaiting(d) < agentRoom) and
    chainId != "" and requestAccountValid(sender) and assetId != "" and symbol != "" and recipient != "" and amount != ""
pure def ask(d: Desk, family: W::WalletFamily, chainId: str, sender: RequestAccount, assetId: str, symbol: str, recipient: str, amount: str, asker: Asker): Desk =
  { waiting: d.waiting.append({ id: d.issued + 1, family: family, chain: RequestedChain({ chainId: chainId }), sender: sender, assetId: assetId, symbol: symbol, recipient: recipient, amount: amount, asker: asker }), issued: d.issued + 1 }
pure val chainIdValues = Set("", "1", "11155111")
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
  d.waiting.every(request => requestChainValid(request.chain) and requestAccountValid(request.sender) and request.assetId != "" and request.symbol != "" and request.recipient != "" and request.amount != "")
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
pure val eval_witness_sometimesADecidedRequestLeaves = (("ask", W::EvmWallet, "1", ExactAccount({ address: "0xC3" }), "native", "ETH", "0xB2", "1.5", OwnerAsks), ("decideRequest", 1, true))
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


### A request amount is a canonical decimal string

Normative. A `TransferRequest.amount` is bound to its **exact bound string** — the canonical decimal string at ask time. The canonical grammar is `^[0-9]+(\.[0-9]+)?$`: no sign, no exponent, no separators, at most one decimal point. `ask` rejects anything else (fail-closed), and checks the asset's on-chain decimals bound plus a per-desk configurable per-request ceiling. `custody` prose and the Dafny proofs bind approval to the request id; this section additionally binds approval to the bound string, because a review UI rendering the string is not otherwise tied to the value a chain adapter later parses.

Binding semantics (normative choice, documented): approval compares the exact bound string, not the parsed numeric value. Two quotes that differ only in representation (`1.5` vs `1.50`) are different quotes; approving against a mismatched bound string fails. Value-based binding would require a canonical-form-plus-decimals tuple; this spec chooses exact-string binding as the simpler fail-closed option.

Idempotency semantics (normative choice, documented): a second approve of the same request id returns the first result (read-your-first-write), so client retries are safe by default and are not confusable with double-spend. Ceiling accounting is desk-level: the per-sender pending total lives in the desk store (same transactional domain as the waiting queue), so two individually valid asks whose amounts exceed the desk ceiling cannot both be approved. Quote freshness: a quote belongs to one operation; approval re-validates quote age against a per-desk TTL (default 300 seconds, injected clock in tests) and rejects a stale quote rather than silently re-quoting.

### Conformance vectors for request amounts

Each vector states an input and the required behavior; conformance harnesses bind these to executable assertions (mock clock, in-memory desk store).

| id | input | call | required |
|---|---|---|---|
| zero-001 | `amount: "0"` | ask | reject (zero-amount requires explicit flag) |
| dust-001 | `amount: "0.000000000000000001"`, 18 decimals | ask | deterministic accept-or-reject, documented; if accepted, bound string exactly as asked |
| overflow-001 | `amount: "1000000000000000000000000000"`, 18 decimals | ask | reject (integer-length/decimals bound) |
| trunc-001 | `amount: "1."` | ask | reject (grammar) |
| drift-001 | ask `1.5`, approve bound string `1.50` | approve | reject approve (bound-string mismatch) |
| drift-002 | ask `1.5`, approve twice with `1.5` | approve | second approve returns first result |
| concur-001 | asks `6` and `5` same sender, desk ceiling 10 | approve both | second approve rejects on ceiling |
| stale-001 | ask, clock +301s, approve | approve | reject stale quote (TTL) |

Verification evidence: harness contract `run(vectors) -> per-vector {id, result, got}`; wallet under test exposes `ask(req) -> requestId`, `approve(requestId, boundString) -> Result`; clock injectable; ceiling config `per_sender_pending_max`.


### Canonical amount: normative error codes and binding contract

Formal model: core invariants (no-resurrect, single execution, drift-fails, desk ceiling, stale-quote rejection) are mirrored as Quint rules in `quint/wallet_amount.qnt` (refs #41795).


Normative. The following refine the canonical amount and conformance sections above. Each requirement carries a required error code and a verification anchor; CI must run the corresponding vectors.

#### Boundary amounts

Before any parse, display, or transfer of a canonical amount, the wallet MUST apply boundary validation. Silent normalization or rounding is prohibited.

1. Zero and dust: amount is `0` or below the chain dust threshold (EVM default: 1 wei) -> `ERR_AMOUNT_BELOW_DUST`; parsing to `0.0` and continuing is prohibited.
2. uint256 overflow: parsed value exceeds 2^256-1 -> `ERR_AMOUNT_OVERFLOW`; adapters MUST NOT truncate high bits.
3. Precision ceiling: fractional digits exceed the chain `decimals` and cannot be canonicalized losslessly -> `ERR_PRECISION_EXCEEDED`.
4. Magnitude ceiling: more than 21 significant decimal digits -> `ERR_AMOUNT_TOO_LARGE` (prevents cross-chain unit-conversion drift).

Adapter parse risk: some adapters floatize 1 wei and display 0, or lose precision converting bignums to Number. Adapters MUST use integers or fixed-point decimal end-to-end; float intermediation is prohibited.

Verification anchor: each vector binds input raw string, chain decimals, expected error code, and an adapter parse-path assertion. CI-blocking.

#### Approval binding (display-execution drift)

The approval MUST bind the display raw string and a precision tag, not merely the canonical numeric value. If the review UI shows `1.5` while the execution layer serializes `1.50` or `1.500000000000000000`, approval MUST fail with `ERR_APPROVAL_DRIFT`.

Rationale: binding the id alone does not prevent display-execution drift; binding the canonical value alone treats `1.5` and `1.50` as equivalent and lets precision disguise pass. The binding object is the tuple `(requestId, displayRaw, precisionTag, canonicalAmount)`; any mismatch rejects.

Required behavior: the display layer records `displayRaw` and `precisionTag` in the approval payload; the execution layer rebuilds and compares field-by-field without reformatting; on mismatch, execution terminates with a re-approval prompt - silently re-quoting is prohibited.

Verification anchor: vectors MUST cover `1.5` vs `1.50`, 18-digit zero-padded variants, scientific-notation variants, and cross-chain decimals variants - each asserts rejection.

#### Concurrent approvals

1. Idempotency: concurrent duplicate approves of one requestId return the first terminal result (idempotent success). A second approve MUST NOT return an error and MUST NOT fire a second execution; a `mode: strict` parameterized duplicate-error variant may be added in future but is out of default behavior.
2. Desk-level ceiling: two individually valid asks whose amounts exceed the desk limit -> the second is rejected at submission with `ERR_DESK_LIMIT_EXCEEDED`; accounting granularity is the desk, not the request.
3. Quote expiry: approval payloads carry a TTL; expired execution returns `ERR_QUOTE_EXPIRED`; silently re-quoting at a new price is prohibited.
4. Terminal states do not resurrect: approved/declined/expired records cannot re-enter the execution queue; the state machine is one-directional.

State and clock constraints: desk-limit counters increment atomically; tests use a mock clock for TTL and a concurrent scheduler to simulate races. The spec does not bind a storage implementation but requires linearizable semantics.

Verification anchor: concurrent tests assert execution count == 1 on double-approve; second ask rejected on combined ceiling; expired clock advance fails execution; resubmitting a terminal record has no effect.
