# @elizaos/plugin-tandahbs-trust-guard

TandaHBS Trust Guard v3.6.1 eliza plugin. Pure Node 22+ ESM, zero external npm dependencies at runtime.

## Installation

Install as an ESM workspace package:

```bash
npm install @elizaos/plugin-tandahbs-trust-guard
```

Or add to your workspace packages:

```json
{
  "workspaces": ["packages/*"],
  "dependencies": {
    "@elizaos/plugin-tandahbs-trust-guard": "^3.6.1"
  }
}
```

## Configuration

The plugin connects to the MCP endpoint via `opts.mcpEndpoint` or reads from environment variable `TANDAHBS_MCP_URL`. Default endpoint: `https://fluxnimbusai.com/mcp`.

```javascript
import { createElizaTandaTrustPlugin } from "@elizaos/plugin-tandahbs-trust-guard";

const plugin = createElizaTandaTrustPlugin({
  mcpEndpoint: "https://your-custom-endpoint.com/mcp", // optional
  fetchFn: customFetch // optional for testing
});
```

## Eliza Plugin Contract

This plugin implements the standard Eliza plugin interface with:

### Actions
- `CHECK_TANDAHBS_WALLET_HYGIENE`: Check wallet hygiene status via MCP
- `VERIFY_TANDAHBS_X402_LEASE`: Verify x402 payment lease validity

### Providers
- `tandahbsStandingProvider`: Provides standing and river utility data

### Evaluators
- `tandahbsPrePaymentEvaluator`: Pre-payment trust evaluation

## Capabilities

- createElizaTandaTrustPlugin(opts) factory with opts.fetchFn injection
- 6 eip155 networks: 480, 8453, 1, 137, 42161, 10
- 7 canonical chain_tier=3 x402 assets with exact on-chain coordinates (network, symbol, address, decimals)
- CTSLP_300S_SESSION_LEASE: 300 second session lease with T15_95_5_GENERATIONAL proof-of-trust (95 percent generational weight)
- 12 zero-key MCP tools served at https://fluxnimbusai.com/mcp
- Whitepaper v3.6: 17 theorems, 50 proofs
- Challenge registry: 22 challenges (KZN-WP27-001 through KZN-WP27-017, plus KZN-START-001 through KZN-START-005)
- Ratified Epoch-1 attester: 0x9a59fD7274084429fA11EA5575C509a7682062B3

## Theorem Registry (KZN-WP27)

KZN-WP27-001 through KZN-WP27-017: 17 theorems, 50 proofs total.

## License

MIT
