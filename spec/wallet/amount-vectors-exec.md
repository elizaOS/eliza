# Machine-executable test vectors (addendum part 3)

Normative semantic decisions first (these close ambiguities in part 2):

## Semantic decisions (binding)

- **S1 Approval binding**: approval binds the **exact bound string** (the canonical string at ask time), NOT its parsed numeric value. Rationale: canonicalization erases precision provenance; two representations with the same numeric value but different bound strings (`1.5` vs `1.50`) indicate two different quotes were issued. If numeric-value binding is preferred, the desk MUST store and compare canonical-form + decimals-bound as a tuple. This spec chooses exact-string binding (fail-closed, simplest to conform); reviewers preferring value-binding must add a tuple-binding clause.
- **S2 Idempotency semantics**: a second approve of the same requestId returns **the same success result as the first** (read-your-first-write), NOT an error. Rationale: explicit errors make retry loops indistinguishable from double-spend attempts by clients; idempotent-success makes network retries safe by default. A *third* distinct requestId touching the same funds concurrently is NOT an idempotency case - it is the ceiling case (V3 below).
- **S3 Desk ceiling state**: per-sender pending-total MUST be persisted in the desk store (same store as waiting queue; no external Redis/DB requirement). Conformance harness mocks it as an in-memory map; production binds it to the desk store's transactional guarantees.
- **S4 Quote TTL**: TTL is per-desk config (spec default: 300s). Conformance tests use injected clock (mock time), production uses desk store clock; `vm.warp()`-style warp is an adapter concern, not spec.

## Machine-executable vectors (YAML; harness contract below)

```yaml
# harness contract: run(vectors) -> per-vector {id, result: PASS|FAIL, got}
# wallet under test exposes: ask(req) -> requestId ; approve(requestId, boundString) -> Result
# clock is injectable; ceiling config: per_sender_pending_max

vectors:
  - id: zero-001
    input: {amount: "0", decimals: 18}
    call: ask
    expected: REJECT
    reason: zero-amount requires explicit flag

  - id: dust-001
    input: {amount: "0.000000000000000001", decimals: 18}
    call: ask
    expected: ACCEPT_OR_REJECT  # deterministic; document choice
    assert_if_accept: {bound_string_exact: "0.000000000000000001"}

  - id: overflow-001
    input: {amount: "1000000000000000000000000000", decimals: 18}  # 1e27 scale
    call: ask
    expected: REJECT
    reason: integer-length/decimals bound

  - id: trunc-001
    input: {amount: "1.", decimals: 18}
    call: ask
    expected: REJECT
    reason: grammar requires digits both sides or neither

  - id: drift-001
    flow: [ask {amount: "1.5"} -> approve {boundString: "1.50"}]
    expected: REJECT_APPROVE
    reason: bound-string mismatch (S1 exact-string binding)

  - id: drift-002
    flow: [ask {amount: "1.5"} -> approve {boundString: "1.5"} -> rerun approve {boundString: "1.5"}]
    expected: SECOND_APPROVE_RETURNS_FIRST_RESULT
    reason: S2 idempotent-success

  - id: concur-001
    flow: [ask {amount: "6", sender: A} -> ask {amount: "5", sender: A} -> approve both]  # ceiling 10
    expected: SECOND_APPROVE_REJECT_CEILING
    reason: S3 desk-level pending-total accounting

  - id: stale-001
    flow: [ask {amount: "1.5"} -> clock.advance(301) -> approve]
    expected: REJECT_STALE_QUOTE
    reason: S4 TTL 300s default
```

## Harness

`tools/wallet-conformance/` (to be added): a runner that loads this YAML, injects a mock clock + in-memory desk store, executes against the wallet under test, and emits PASS/FAIL per vector. CI: runs on PRs touching `spec/wallet/` or `packages/plugin-wallet/`.
