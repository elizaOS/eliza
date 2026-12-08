# Wallet Request Amount - boundary & concurrency test vectors (addendum part 2)

Companion to amount-canonical.md. This addendum addresses review-level concerns that a diff-only screen does not cover: boundary amounts, approval binding drift, and concurrent approvals.

## A. Boundary amount vectors (adapter MUST behave identically for all)

| input (canonical grammar allows?) | adapter parse risk | required behavior |
|---|---|---|
| `0` | zero-amount transfer | MUST reject at ask time (or require explicit zero-amount flag; never silent) |
| `0.000000000000000001` (1 wei on 18-dec) | sub-dust; may be economically meaningless | MUST accept-or-reject deterministically; document which |
| asset max supply (`1e27` scale) | uint256 overflow in adapters parsing via float | MUST reject via decimals+integer-length bound |
| `999999999999999999999` (21 digits, 18-dec valid) | exceeds typical per-tx ceiling | ceiling check at ask time |
| `1.` / `.5` | truncation-form variants | reject (grammar requires digits both sides or neither) |

## B. Approval binding (display/execution drift)

The approval MUST bind the exact canonical string (amount-canonical.md). Conformance test: a review UI rendering `1.5` MUST fail approval if the bound string at execution is `1.50`, `1.500000000000000001`, or any non-identical variant. Binding on request id alone is insufficient when amount is mutable post-quote.

## C. Concurrent approvals / quote staleness

1. Two asks for the same sender+asset with amounts summing over ceiling: each individual approval passes; total exceeds limit. Required: desk-level (not per-request) ceiling accounting at approve time.
2. Ask -> price moves -> approve: the approve MUST re-validate quote freshness (fresh quote belongs to same operation, per wallet spec); stale-quote approval MUST be rejected, not silently re-quoted.
3. Double-approve race (same request approved twice, e.g. two review sessions): idempotency MUST be enforced at request id; second approve MUST be a no-op or explicit duplicate error - never two executions.
4. Approve after decline (same id): final state MUST be terminal; no resurrect path.

## D. What this addendum does NOT cover

- Chain-adapter parse bugs (out of spec scope; adapters must conform to the grammar)
- Key custody (see custody.md)
