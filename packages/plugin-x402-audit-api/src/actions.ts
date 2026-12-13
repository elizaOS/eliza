import { Action, ActionExample, HandlerCallback, IAgentRuntime, Memory, State } from "@elizaos/core";
import { X402AuditApiClient } from "./x402AuditApiClient";
import { X402_AUDIT_API_CONFIG } from "./constants";
import { queryInputSchema, marketPulseInputSchema, addressRiskInputSchema, solanaTokenAuditInputSchema, securityScanInputSchema } from "./types";

const x402Client = new X402AuditApiClient({
  baseUrl: X402_AUDIT_API_CONFIG.baseUrl,
  restBaseUrl: X402_AUDIT_API_CONFIG.restBaseUrl,
  paymentConfig: X402_AUDIT_API_CONFIG.paymentConfig,
  tools: X402_AUDIT_API_CONFIG.tools,
});

function createActionResponse(text: string, action: string): any {
  return {
    text,
    action,
    data: {},
  };
}

export const queryAction: Action = {
  name: "X402_AUDIT_QUERY",
  description: "Static JSON/ABI/GitHub repo metadata audit via x402 Audit API ($0.01 USDC per call)",
  similes: ["AUDIT_JSON", "AUDIT_ABI", "AUDIT_REPO", "CHECK_JSON", "CHECK_ABI", "CHECK_REPO"],
  examples: [
    [
      {
        user: "user",
        content: { text: "Audit this JSON: {\"name\": \"test\", \"value\": 123}" },
      },
      {
        user: "assistant",
        content: { text: "Auditing JSON structure...", action: "X402_AUDIT_QUERY" },
      },
    ],
    [
      {
        user: "user",
        content: { text: "Audit the GitHub repo coinbase/agentkit" },
      },
      {
        user: "assistant",
        content: { text: "Auditing GitHub repo coinbase/agentkit...", action: "X402_AUDIT_QUERY" },
      },
    ],
  ],
  validate: async (runtime: IAgentRuntime, message: Memory) => {
    return true;
  },
  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state: State,
    _options: any,
    callback: HandlerCallback,
  ) => {
    try {
      const text = message.content.text || "";
      let input: { json?: any; abi?: any; repo?: string } = {};
      const jsonMatch = text.match(/\{.*\}/);
      const repoMatch = text.match(/([a-zA-Z0-9-]+\/[a-zA-Z0-9-_.]+)/);

      if (jsonMatch) {
        input.json = JSON.parse(jsonMatch[0]);
      } else if (repoMatch) {
        input.repo = repoMatch[1];
      } else {
        callback(createActionResponse("Please provide JSON, ABI, or GitHub repo (owner/name) to audit.", "X402_AUDIT_QUERY"));
        return;
      }

      const result = await x402Client.callTool("query", input);
      callback(createActionResponse(`Audit completed: ${JSON.stringify(result, null, 2)}`, "X402_AUDIT_QUERY"));
    } catch (error: any) {
      callback(createActionResponse(`Audit failed: ${error.message}`, "X402_AUDIT_QUERY"));
    }
  },
};

export const marketPulseAction: Action = {
  name: "X402_MARKET_PULSE",
  description: "Get real-time Binance Spot market data for symbols ($0.01 USDC per call)",
  similes: ["MARKET_DATA", "PRICE_CHECK", "CRYPTO_PRICES", "BINANCE_PULSE"],
  examples: [
    [
      {
        user: "user",
        content: { text: "Get market pulse for BTCUSDC, ETHUSDC, SOLUSDC" },
      },
      {
        user: "assistant",
        content: { text: "Fetching market pulse...", action: "X402_MARKET_PULSE" },
      },
    ],
  ],
  validate: async (runtime: IAgentRuntime, message: Memory) => true,
  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state: State,
    _options: any,
    callback: HandlerCallback,
  ) => {
    try {
      const text = message.content.text || "";
      const symbols = text.match(/[A-Z]{3,10}(USDC|USDT|BUSD)/g) || ["BTCUSDC", "ETHUSDC", "SOLUSDC"];

      const result = await x402Client.callTool("market-pulse", { symbols });
      callback(createActionResponse(`Market pulse: ${JSON.stringify(result, null, 2)}`, "X402_MARKET_PULSE"));
    } catch (error: any) {
      callback(createActionResponse(`Market pulse failed: ${error.message}`, "X402_MARKET_PULSE"));
    }
  },
};

export const addressRiskAction: Action = {
  name: "X402_ADDRESS_RISK",
  description: "Check EVM token risk (honeypot, taxes, proxy, ownership) via GoPlus ($0.02 USDC per call)",
  similes: ["TOKEN_RISK", "HONEYPOT_CHECK", "ADDRESS_SECURITY", "TOKEN_SAFETY"],
  examples: [
    [
      {
        user: "user",
        content: { text: "Check risk for 0xA0b86a33E6441b8C450505c1b9E3A4C5F1d0F0D9" },
      },
      {
        user: "assistant",
        content: { text: "Checking address risk...", action: "X402_ADDRESS_RISK" },
      },
    ],
  ],
  validate: async (runtime: IAgentRuntime, message: Memory) => true,
  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state: State,
    _options: any,
    callback: HandlerCallback,
  ) => {
    try {
      const text = message.content.text || "";
      const addressMatch = text.match(/0x[a-fA-F0-9]{40}/);
      if (!addressMatch) {
        callback(createActionResponse("Please provide a valid Ethereum address (0x...).", "X402_ADDRESS_RISK"));
        return;
      }

      const result = await x402Client.callTool("address-risk", { address: addressMatch[0], chainId: "8453" });
      callback(createActionResponse(`Address risk check: ${JSON.stringify(result, null, 2)}`, "X402_ADDRESS_RISK"));
    } catch (error: any) {
      callback(createActionResponse(`Address risk check failed: ${error.message}`, "X402_ADDRESS_RISK"));
    }
  },
};

export const solanaTokenAuditAction: Action = {
  name: "X402_SOLANA_TOKEN_AUDIT",
  description: "Audit Solana SPL token mint (authorities, liquidity, volume, pair info) ($0.05 USDC per call)",
  similes: ["SOLANA_AUDIT", "SPL_AUDIT", "MINT_AUDIT", "SOLANA_TOKEN_CHECK"],
  examples: [
    [
      {
        user: "user",
        content: { text: "Audit Solana token mint EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
      },
      {
        user: "assistant",
        content: { text: "Auditing Solana token...", action: "X402_SOLANA_TOKEN_AUDIT" },
      },
    ],
  ],
  validate: async (runtime: IAgentRuntime, message: Memory) => true,
  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state: State,
    _options: any,
    callback: HandlerCallback,
  ) => {
    try {
      const text = message.content.text || "";
      const mintMatch = text.match(/[A-Za-z0-9]{32,44}/);
      if (!mintMatch) {
        callback(createActionResponse("Please provide a valid Solana SPL mint address.", "X402_SOLANA_TOKEN_AUDIT"));
        return;
      }

      const result = await x402Client.callTool("solana-token-audit", { mint: mintMatch[0] });
      callback(createActionResponse(`Solana token audit: ${JSON.stringify(result, null, 2)}`, "X402_SOLANA_TOKEN_AUDIT"));
    } catch (error: any) {
      callback(createActionResponse(`Solana token audit failed: ${error.message}`, "X402_SOLANA_TOKEN_AUDIT"));
    }
  },
};

export const securityScanAction: Action = {
  name: "X402_SECURITY_SCAN",
  description: "Deep static security scan for ABIs, files, and GitHub repos (injection, secrets, vulnerabilities) ($0.10 USDC per call)",
  similes: ["SECURITY_AUDIT", "VULN_SCAN", "CODE_SCAN", "INJECTION_CHECK", "SECRET_SCAN"],
  examples: [
    [
      {
        user: "user",
        content: { text: "Security scan the repo openzeppelin/openzeppelin-contracts" },
      },
      {
        user: "assistant",
        content: { text: "Running security scan...", action: "X402_SECURITY_SCAN" },
      },
    ],
  ],
  validate: async (runtime: IAgentRuntime, message: Memory) => true,
  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state: State,
    _options: any,
    callback: HandlerCallback,
  ) => {
    try {
      const text = message.content.text || "";
      const repoMatch = text.match(/([a-zA-Z0-9-]+\/[a-zA-Z0-9-_.]+)/);

      let input: { abi?: any[]; files?: Array<{path: string; content: string}>; repo?: string } = {};
      if (repoMatch) {
        input.repo = repoMatch[1];
      } else {
        callback(createActionResponse("Please provide a GitHub repo (owner/name) for security scan.", "X402_SECURITY_SCAN"));
        return;
      }

      const result = await x402Client.callTool("security-scan", input);
      callback(createActionResponse(`Security scan completed: ${JSON.stringify(result, null, 2)}`, "X402_SECURITY_SCAN"));
    } catch (error: any) {
      callback(createActionResponse(`Security scan failed: ${error.message}`, "X402_SECURITY_SCAN"));
    }
  },
};

export const x402AuditApiActions = [
  queryAction,
  marketPulseAction,
  addressRiskAction,
  solanaTokenAuditAction,
  securityScanAction,
];