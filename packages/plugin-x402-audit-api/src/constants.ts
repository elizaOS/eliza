/**
 * x402 Audit API Plugin Constants
 */

export const X402_AUDIT_API_CONFIG = {
  name: "x402-audit-api",
  description: "Deterministic static security audits for AI agents paid per call via x402 (USDC on Base)",
  baseUrl: "https://x402-mcp-bridge.mud-decimal-451.workers.dev/mcp",
  restBaseUrl: "https://x402-audit-api.mud-decimal-451.workers.dev",
  paymentConfig: {
    network: "eip155:8453",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC on Base
    payTo: "0x86AC907eaB1a45A7c1d8c5Fe5264e72C017378fE",
    maxAmountUsd: 1.00,
    confirmationRequired: true,
  },
  tools: [
    {
      name: "query",
      amount: 10000,
      description: "Static JSON/ABI/GitHub repo audit ($0.01 USDC)",
      restEndpoint: "/api/query",
    },
    {
      name: "market-pulse",
      amount: 10000,
      description: "Binance Spot market pulse ($0.01 USDC)",
      restEndpoint: "/api/market-pulse",
    },
    {
      name: "address-risk",
      amount: 20000,
      description: "EVM token risk check ($0.02 USDC)",
      restEndpoint: "/api/address-risk",
    },
    {
      name: "solana-token-audit",
      amount: 50000,
      description: "Solana SPL mint audit ($0.05 USDC)",
      restEndpoint: "/api/solana-token-audit",
    },
    {
      name: "security-scan",
      amount: 100000,
      description: "Deep static security scan ($0.10 USDC)",
      restEndpoint: "/api/security-scan",
    },
  ],
} as const;