import { Plugin } from "@elizaos/core";
import { x402AuditApiActions } from "./actions";
import { X402_AUDIT_API_CONFIG } from "./constants";
import { X402AuditApiClient } from "./x402AuditApiClient";

export const x402AuditApiPlugin: Plugin = {
  name: "x402-audit-api",
  description: "Deterministic static security audits for AI agents: JSON/ABI/GitHub repo audits, Solana SPL token audits, EVM address risk, market pulse, and deep security scans. Paid per call via x402 (USDC on Base, eip155:8453).",
  actions: [
    ...x402AuditApiActions,
  ],
  providers: [],
  evaluators: [],
  services: [],
  clients: [],
  async init(config?: { evmPrivateKey?: string; maxAmountUsd?: number }) {
    console.log("[x402-audit-api] Plugin initialized");
  },
};

export default x402AuditApiPlugin;
export { X402_AUDIT_API_CONFIG } from "./constants";
export { X402AuditApiClient } from "./x402AuditApiClient";
export { x402AuditApiActions } from "./actions";
export * from "./types";
export * from "./constants";