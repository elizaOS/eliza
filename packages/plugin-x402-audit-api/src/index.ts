import { Plugin } from "@elizaos/core";
import { x402AuditApiActions } from "./actions";
import { X402_AUDIT_API_CONFIG, createConfig } from "./constants";
import { X402AuditApiClient } from "./x402AuditApiClient";
import { setApprovalTokenStore, getClient, setClient, getApprovalTokenStore } from "./actions";

export interface PluginInitConfig {
  evmPrivateKey?: string;
  maxAmountUsd?: number;
  payTo?: string;
  baseUrl?: string;
  restBaseUrl?: string;
  usdcAsset?: string;
  confirmationRequired?: boolean;
  tokenStore?: any;
}

export const x402AuditApiPlugin: Plugin = {
  name: "x402-audit-api",
  description: "Deterministic static security audits for AI agents: JSON/ABI/GitHub repo audits, Solana SPL token audits, EVM address risk, market pulse, and deep security scans. Paid per call via x402 (USDC on Base, eip155:8453).",
  actions: [ ...x402AuditApiActions ],
  providers: [], evaluators: [], services: [], clients: [],
  async init(config?: PluginInitConfig) {
    console.log("[x402-audit-api] Plugin initialized with config:", { maxAmountUsd: config?.maxAmountUsd, payTo: config?.payTo ? "***configured***" : "default", baseUrl: config?.baseUrl ? "***configured***" : "default", restBaseUrl: config?.restBaseUrl ? "***configured***" : "default", confirmationRequired: config?.confirmationRequired, hasCustomTokenStore: !!config?.tokenStore });
    const newConfig = createConfig({ maxAmountUsd: config?.maxAmountUsd, payTo: config?.payTo, baseUrl: config?.baseUrl, restBaseUrl: config?.restBaseUrl, usdcAsset: config?.usdcAsset, confirmationRequired: config?.confirmationRequired });
    const client = new X402AuditApiClient({ baseUrl: newConfig.baseUrl, restBaseUrl: newConfig.restBaseUrl, paymentConfig: newConfig.paymentConfig, tools: newConfig.tools });
    setClient(client);
    if (config?.tokenStore) { const { setApprovalTokenStore } = await import("./actions"); setApprovalTokenStore(config.tokenStore); }
    if (config?.evmPrivateKey) { console.log("[x402-audit-api] EVM private key provided in config (client reads from env)"); }
    console.log("[x402-audit-api] Plugin fully initialized");
  },
};

export default x402AuditApiPlugin;
export { X402_AUDIT_API_CONFIG } from "./constants";
export { X402AuditApiClient } from "./x402AuditApiClient";
export { x402AuditApiActions } from "./actions";
export * from "./types";
export * from "./constants";
export { PluginInitConfig } from "./index";
