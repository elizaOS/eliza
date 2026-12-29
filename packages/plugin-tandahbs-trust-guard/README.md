# plugin-tandahbs-trust-guard v3.6.3

Zero-dependency Eliza plugin for TandaHBS trust scoring with secp256k1 ecrecover verification.

## Privacy Defaults

**mcpEndpoint is strictly opt-in.** By default, `createElizaTandaTrustPlugin({})` has `mcpEndpoint === null` and makes ZERO outbound network calls.

To enable remote MCP endpoint:
* Pass `opts.mcpEndpoint = "https://fluxnimbusai.com/mcp"` explicitly, OR
* Set environment variable `TANDAHBS_MCP_URL=https://fluxnimbusai.com/mcp`

Without opt-in, all trust attestation verification runs offline via local secp256k1 ecrecover.

## Offline Capabilities (when mcpEndpoint === null)

The following functions work 100% offline with no network calls:
* `recoverTrustAttestationV2Signer` for local secp256k1 signature recovery
* `verifyTrustAttestation(..., { remoteVerify: false })` for offline verification mode
* `VERIFY_TANDAHBS_X402_LEASE` for local lease verification via ecrecover
* `keccak256` for pure JavaScript Keccak-256 hash
* `createSessionLease` for session lease creation
* `computeTrustScore` for trust score computation
* `selftest()` for self-test suite

## BigInt Precision for uint256

Values > 2^53 are preserved via BigInt encoding. The `encodeValue` function accepts:
* `bigint` values directly
* String representations matching `/^-?\d+$|^0x[0-9a-fA-F]+$/`
* Safe integers via `Number.isSafeInteger(value)`

Unsafe numbers (> Number.MAX_SAFE_INTEGER) or floats throw `RangeError`.

## Installation

```bash
pnpm add @elizaos/plugin-tandahbs-trust-guard
```

## Usage

```javascript
import { createElizaTandaTrustPlugin } from "@elizaos/plugin-tandahbs-trust-guard";

// Offline mode (default, zero network egress)
const plugin = createElizaTandaTrustPlugin({});

// Remote MCP opt-in
const pluginWithRemote = createElizaTandaTrustPlugin({
  mcpEndpoint: "https://fluxnimbusai.com/mcp"
});
```

## License

MIT


Note: Version 3.6.3 introduces strict integer parsing via `parseStrictUint256` and covenant binding verification via `verifyCovenantPayToBinding`. The optional `mcpEndpoint` configuration remains unchanged.
