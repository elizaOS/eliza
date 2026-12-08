# Wallet Request Amount - canonical representation (proposed addendum)

## Problem

spec/wallet/requests.md validates a TransferRequest.amount only as `amount != ""` (requests.md L58), and amount is carried as an opaque str through ask -> review -> approve -> execution. Neither custody.md (239 lines) nor requests.proof.dfy constrains amount semantics (0 occurrences of "amount").

A review UI that renders the string is not bound to the value a chain adapter later parses. Known failure classes for opaque amount strings:

1. Negative / signed values: "-1.5" passes `amount != ""`.
2. Exponent forms: "1e308" parses differently per adapter.
3. Precision overflow: ERC-20 18-decimals strings longer than the adapter parser keeps (float parse loses significant digits).
4. Locale separators: "1,5" (comma decimal) vs "15".
5. Display/execution drift: review shows "1.5", adapter receives "1.500000000000000001" - approval binds a different value than executed.

## Proposed normative addendum

A request amount MUST be a canonical decimal string before it may enter review:

- grammar: [0-9]+(.  [0-9]+)?  -- no sign, no exponent, no separators, at most one decimal point
- decimals: the asset's on-chain decimals bound MUST be checked at ask time (reject > decimals precision)
- the approval MUST bind the exact canonical string; the chain adapter MUST parse only this grammar and reject anything else (fail-closed)
- per-asset and per-request ceilings SHOULD be configurable and enforced at ask time

The existing Dafny proofs bind approval to the request id; this addendum binds approval to the amount canonical form, closing the display/execution gap.

## Test vectors (must reject unless canonical)

| input | verdict |
|---|---|
| -1.5 | reject (signed) |
| 1e308 | reject (exponent) |
| 1,5 | reject (separator) |
| 0.123456789012345678901 on 18-decimals asset | reject (precision overflow) |
| 1.5 | accept |
