/**
 * x402 Audit API Plugin Constants - Configurable via env vars and init(config)
 */

interface ConfigOverrides {
  payTo?: string;
  usdcAsset?: string;
  baseUrl?: string;
  restBaseUrl?: string;
  maxAmountUsd?: number;
  confirmationRequired?: boolean;
}

function getEnvOrDefault(envVar: string, defaultValue: string): string {
  const env = typeof process !== "undefined" ? process.env : {};
  return env[envVar] || defaultValue;
}

function getNumberEnvOrDefault(envVar: string, defaultValue: number): number {
  const env = typeof process !== "undefined" ? process.env : {};
  const val = env[envVar];
  return val ? parseFloat(val) : defaultValue;
}

function getBooleanEnvOrDefault(envVar: string, defaultValue: boolean): boolean {
  const env = typeof process !== "undefined" ? process.env : {};
  const val = env[envVar];
  if (val === undefined) return defaultValue;
  return val === "true" || val === "1";
}

function buildConfig(overrides?: ConfigOverrides) {
  return {
    name: "x402-audit-api",
    description: "Deterministic static security audits for AI agents paid per call via x402 (USDC on Base)",
    baseUrl: overrides?.baseUrl || getEnvOrDefault("X402_AUDIT_BASE_URL", "https://x402-mcp-bridge.mud-decimal-451.workers.dev/mcp"),
    restBaseUrl: overrides?.restBaseUrl || getEnvOrDefault("X402_AUDIT_REST_URL", "https://x402-audit-api.mud-decimal-451.workers.dev"),
    paymentConfig: {
      network: "eip155:8453",
      asset: overrides?.usdcAsset || getEnvOrDefault("X402_AUDIT_USDC_ASSET", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
      payTo: overrides?.payTo || getEnvOrDefault("X402_AUDIT_PAY_TO", "0x86AC907eaB1a45A7c1d8c5Fe5264e72C017378fE"),
      maxAmountUsd: overrides?.maxAmountUsd ?? getNumberEnvOrDefault("X402_AUDIT_MAX_AMOUNT_USD", 1.00),
      confirmationRequired: overrides?.confirmationRequired ?? getBooleanEnvOrDefault("X402_AUDIT_CONFIRMATION_REQUIRED", true),
    },
    tools: [
      { name: "query", amount: 10000, description: "Static JSON/ABI/GitHub repo audit ($0.01 USDC)", restEndpoint: "/api/query" },
      { name: "market-pulse", amount: 10000, description: "Binance Spot market pulse ($0.01 USDC)", restEndpoint: "/api/market-pulse" },
      { name: "address-risk", amount: 20000, description: "EVM token risk check ($0.02 USDC)", restEndpoint: "/api/address-risk" },
      { name: "solana-token-audit", amount: 50000, description: "Solana SPL mint audit ($0.05 USDC)", restEndpoint: "/api/solana-token-audit" },
      { name: "security-scan", amount: 100000, description: "Deep static security scan ($0.10 USDC)", restEndpoint: "/api/security-scan" },
    ],
  } as const;
}

export const X402_AUDIT_API_CONFIG = buildConfig();

export function createConfig(overrides?: ConfigOverrides) {
  return buildConfig(overrides);
}
