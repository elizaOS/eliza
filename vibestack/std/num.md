# Numbers

Standard bounded and arbitrary-precision integer types, exact bounds, range
predicates, and monotonicity laws. Import as `import num.* from "./num"` or
`import num as Num from "./num"`.

## Bounded integer types

### Fixed-width and arbitrary-precision integer aliases

Every type aliases Quint `int` so arithmetic works directly in simulation and
proofs while code generators map each type to its exact target width and wire
representation.

```quint
type SafeInt = int
type I64 = int
type U64 = int
type I128 = int
type U128 = int
type I256 = int
type U256 = int
type BigInt = int
```

## Exact bounds

### Inclusive bounds for every fixed-width integer type

```quint
pure val MIN_SAFE_INT: SafeInt = -9007199254740991
pure val MAX_SAFE_INT: SafeInt = 9007199254740991
pure val MIN_I64: I64 = -9223372036854775808
pure val MAX_I64: I64 = 9223372036854775807
pure val MAX_U64: U64 = 18446744073709551615
pure val MIN_I128: I128 = -170141183460469231731687303715884105728
pure val MAX_I128: I128 = 170141183460469231731687303715884105727
pure val MAX_U128: U128 = 340282366920938463463374607431768211455
pure val MIN_I256: I256 = -57896044618658097711785492504343953926634992332820282019728792003956564819968
pure val MAX_I256: I256 = 57896044618658097711785492504343953926634992332820282019728792003956564819967
pure val MAX_U256: U256 = 115792089237316195423570985008687907853269984665640564039457584007913129639935
```

## Range predicates

### Checking whether an integer fits in a bounded type

```quint
pure def isSafeInt(x: BigInt): bool = MIN_SAFE_INT <= x and x <= MAX_SAFE_INT
pure def isI64(x: BigInt): bool = MIN_I64 <= x and x <= MAX_I64
pure def isU64(x: BigInt): bool = 0 <= x and x <= MAX_U64
pure def isI128(x: BigInt): bool = MIN_I128 <= x and x <= MAX_I128
pure def isU128(x: BigInt): bool = 0 <= x and x <= MAX_U128
pure def isI256(x: BigInt): bool = MIN_I256 <= x and x <= MAX_I256
pure def isU256(x: BigInt): bool = 0 <= x and x <= MAX_U256
```

## Monotonicity laws

### Wider integer types contain narrower ones

```quint
pure def lawSafeIntFitsInI64(x: BigInt): bool = isSafeInt(x) implies isI64(x)
pure def lawU64FitsInU128(x: BigInt): bool = isU64(x) implies isU128(x)
pure def lawU128FitsInU256(x: BigInt): bool = isU128(x) implies isU256(x)
```
