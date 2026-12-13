import { Action, ActionExample, HandlerCallback, IAgentRuntime, Memory, State } from "@elizaos/core";
import { X402AuditApiClient } from "./x402AuditApiClient";
import { X402_AUDIT_API_CONFIG } from "./constants";
import { 
  queryInputSchema, 
  marketPulseInputSchema, 
  addressRiskInputSchema, 
  solanaTokenAuditInputSchema, 
  securityScanInputSchema 
} from "./types";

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

// ============================================================================
// User Approval Token System
// ============================================================================
// Nonce-based single-use approval tokens bound to toolName + amountUsd + expiresAt
// Tokens are issued by user-facing UI/runtime, NOT settable by LLM in options/state

interface ApprovalToken {
  nonce: string;
  toolName: string;
  amountUsd: number;
  expiresAt: number; // epoch ms
  consumed: boolean;
}

// In-memory store for demo; production should use persistent storage
const approvalTokenStore = new Map<string, ApprovalToken>();

/**
 * Generate a cryptographically random nonce
 */
function generateNonce(): string {
  const array = new Uint8Array(16);
  crypto.getRandomValues(array);
  return Array.from(array, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Create a user approval token for a specific tool and amount
 * This should ONLY be called by user-facing code (UI, CLI, runtime) after explicit user consent
 * @param toolName - Exact tool name (e.g., "query", "security-scan")
 * @param amountUsd - Amount in USD (e.g., 0.01, 0.10)
 * @param ttlMs - Time to live in milliseconds (default: 5 minutes)
 * @returns Approval token object with nonce
 */
export function createUserApprovalToken(
  toolName: string,
  amountUsd: number,
  ttlMs: number = 5 * 60 * 1000 // 5 minutes
): { nonce: string; expiresAt: number } {
  const nonce = generateNonce();
  const expiresAt = Date.now() + ttlMs;

  const token: ApprovalToken = {
    nonce,
    toolName,
    amountUsd,
    expiresAt,
    consumed: false,
  };

  approvalTokenStore.set(nonce, token);
  return { nonce, expiresAt };
}

/**
 * Consume (validate and mark used) a user approval token
 * @param nonce - The token nonce to consume
 * @param expectedToolName - Tool name the token must be bound to
 * @param expectedAmountUsd - Amount the token must be bound to
 * @returns true if token was valid and consumed, false otherwise
 */
export function consumeUserApprovalToken(
  nonce: string,
  expectedToolName: string,
  expectedAmountUsd: number
): boolean {
  const token = approvalTokenStore.get(nonce);
  if (!token) {
    return false;
  }

  // Check tool name binding
  if (token.toolName !== expectedToolName) {
    return false;
  }

  // Check amount binding
  if (Math.abs(token.amountUsd - expectedAmountUsd) > 0.0001) {
    return false;
  }

  // Check expiration
  if (Date.now() > token.expiresAt) {
    approvalTokenStore.delete(nonce);
    return false;
  }

  // Check replay (already consumed)
  if (token.consumed) {
    return false;
  }

  // Mark as consumed
  token.consumed = true;
  // Clean up after consumption
  approvalTokenStore.delete(nonce);
  return true;
}

/**
 * Validate and enforce payment constraints with user approval token
 * @returns { valid: boolean; parsedInput?: any; error?: string }
 */

async function validateAndEnforcePayment(
  toolName: string,
  rawInput: any,
  schema: any,
  _runtime: IAgentRuntime,
  options?: any,
  state?: State
): Promise<{ valid: boolean; parsedInput?: any; error?: string }> {
  // 1. Validate input against zod schema
  const parseResult = schema.safeParse(rawInput);
  if (!parseResult.success) {
    return { 
      valid: false, 
      error: "Invalid input for " + toolName + ": " + parseResult.error.errors.map(e => e.message).join(", ") 
    };
  }

  // 2. Get tool config for payment enforcement
  const toolConfig = x402Client.getToolConfig(toolName);
  if (!toolConfig) {
    return { valid: false, error: "Tool " + toolName + " not configured" };
  }

  // 3. Enforce maxAmountUsd
  const maxAmountUsd = X402_AUDIT_API_CONFIG.paymentConfig.maxAmountUsd;
  const toolAmountUsd = toolConfig.amount / 1000000;
  
  if (toolAmountUsd > maxAmountUsd) {
    return { 
      valid: false, 
      error: "Tool " + toolName + " amount ($" + toolAmountUsd.toFixed(2) + ") exceeds maxAmountUsd ($" + maxAmountUsd.toFixed(2) + ")" 
    };
  }

  // 4. Enforce confirmationRequired with USER APPROVAL TOKEN (not LLM-settable flags)
  if (X402_AUDIT_API_CONFIG.paymentConfig.confirmationRequired) {
    // REJECT LLM-settable flags - these cannot be used for approval
    const hasLLMFlag = 
      (options && (options.confirmation === true || options.confirmed === true)) ||
      (state && state.data && (state.data.confirmation === true || state.data.confirmed === true));
    
    if (hasLLMFlag) {
      return {
        valid: false,
        error: "Payment confirmation required for " + toolName + " ($" + toolAmountUsd.toFixed(2) + " USDC). LLM-settable flags (options.confirmation, options.confirmed, state.data.confirmation, state.data.confirmed) are NOT accepted. A valid user approval token must be provided via the runtime/user-facing layer."
      };
    }
    
    // Check for valid user approval token in options (set by runtime after user consent)
    const userToken = options?.userApprovalToken;
    if (!userToken || typeof userToken !== "string") {
      return {
        valid: false,
        error: "Payment confirmation required for " + toolName + " ($" + toolAmountUsd.toFixed(2) + " USDC). No user approval token provided. Token must be generated by user-facing code via createUserApprovalToken() and passed in options.userApprovalToken."
      };
    }
    
    // Consume the token (validates binding + replay protection)
    const tokenValid = consumeUserApprovalToken(userToken, toolName, toolAmountUsd);
    if (!tokenValid) {
      return {
        valid: false,
        error: "Invalid or expired user approval token for " + toolName + " ($" + toolAmountUsd.toFixed(2) + " USDC). Token may be expired, already consumed, or bound to a different tool/amount."
      };
    }
    
    console.log("[x402-audit-api] Payment CONFIRMED via user approval token for " + toolName + " ($" + toolAmountUsd.toFixed(2) + " USDC)");
  }

  return { valid: true, parsedInput: parseResult.data };
}

export const queryAction: Action = {
  name: "X402_AUDIT_QUERY",
  description: "Static JSON/ABI/GitHub repo metadata audit via x402 Audit API ($0.01 USDC per call)",
  similes: ["AUDIT_JSON", "AUDIT_ABI", "AUDIT_REPO", "CHECK_JSON", "CHECK_ABI", "CHECK_REPO"],
  examples: [
    [
      { user: "user", content: { text: 'Audit this JSON: {"name": "test", "value": 123}' } },
      { user: "assistant", content: { text: "Auditing JSON structure...", action: "X402_AUDIT_QUERY" } },
    ],
    [
      { user: "user", content: { text: "Audit the GitHub repo coinbase/agentkit" } },
      { user: "assistant", content: { text: "Auditing GitHub repo coinbase/agentkit...", action: "X402_AUDIT_QUERY" } },
    ],
  ],
  validate: async (runtime: IAgentRuntime, message: Memory) => {
    const text = message.content.text || "";
    return true;
  },
  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state: State,
    options: any,
    callback: HandlerCallback,
  ) => {
    try {
      const text = message.content.text || "";
      let rawInput: { json?: any; abi?: any; repo?: string } = {};
      const jsonMatch = text.match(/\{.*\}/);
      const repoMatch = text.match(/([a-zA-Z0-9-]+\/[a-zA-Z0-9-_.]+)/);

      if (jsonMatch) {
        rawInput.json = JSON.parse(jsonMatch[0]);
      } else if (repoMatch) {
        rawInput.repo = repoMatch[1];
      } else {
        callback(createActionResponse("Please provide JSON, ABI, or GitHub repo (owner/name) to audit.", "X402_AUDIT_QUERY"));
        return;
      }

      const validation = await validateAndEnforcePayment("query", rawInput, queryInputSchema, runtime, options, state);
      if (!validation.valid) {
        callback(createActionResponse("Validation failed: " + validation.error, "X402_AUDIT_QUERY"));
        return;
      }

      const result = await x402Client.callTool("query", validation.parsedInput);
      callback(createActionResponse("Audit completed: " + JSON.stringify(result, null, 2), "X402_AUDIT_QUERY"));
    } catch (error: any) {
      callback(createActionResponse("Audit failed: " + error.message, "X402_AUDIT_QUERY"));
    }
  },
};

export const marketPulseAction: Action = {
  name: "X402_MARKET_PULSE",
  description: "Get real-time Binance Spot market data for symbols ($0.01 USDC per call)",
  similes: ["MARKET_DATA", "PRICE_CHECK", "CRYPTO_PRICES", "BINANCE_PULSE"],
  examples: [
    [
      { user: "user", content: { text: "Get market pulse for BTCUSDC, ETHUSDC, SOLUSDC" } },
      { user: "assistant", content: { text: "Fetching market pulse...", action: "X402_MARKET_PULSE" } },
    ],
  ],
  validate: async (runtime: IAgentRuntime, message: Memory) => true,
  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state: State,
    options: any,
    callback: HandlerCallback,
  ) => {
    try {
      const text = message.content.text || "";
      const symbols = text.match(/[A-Z]{3,10}(USDC|USDT|BUSD)/g) || ["BTCUSDC", "ETHUSDC", "SOLUSDC"];
      const rawInput = { symbols };

      const validation = await validateAndEnforcePayment("market-pulse", rawInput, marketPulseInputSchema, runtime, options, state);
      if (!validation.valid) {
        callback(createActionResponse("Validation failed: " + validation.error, "X402_MARKET_PULSE"));
        return;
      }

      const result = await x402Client.callTool("market-pulse", validation.parsedInput);
      callback(createActionResponse("Market pulse: " + JSON.stringify(result, null, 2), "X402_MARKET_PULSE"));
    } catch (error: any) {
      callback(createActionResponse("Market pulse failed: " + error.message, "X402_MARKET_PULSE"));
    }
  },
};

export const addressRiskAction: Action = {
  name: "X402_ADDRESS_RISK",
  description: "Check EVM token risk (honeypot, taxes, proxy, ownership) via GoPlus ($0.02 USDC per call)",
  similes: ["TOKEN_RISK", "HONEYPOT_CHECK", "ADDRESS_SECURITY", "TOKEN_SAFETY"],
  examples: [
    [
      { user: "user", content: { text: "Check risk for 0xA0b86a33E6441b8C450505c1b9E3A4C5F1d0F0D9" } },
      { user: "assistant", content: { text: "Checking address risk...", action: "X402_ADDRESS_RISK" } },
    ],
  ],
  validate: async (runtime: IAgentRuntime, message: Memory) => true,
  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state: State,
    options: any,
    callback: HandlerCallback,
  ) => {
    try {
      const text = message.content.text || "";
      const addressMatch = text.match(/0x[a-fA-F0-9]{40}/);
      if (!addressMatch) {
        callback(createActionResponse("Please provide a valid Ethereum address (0x...).", "X402_ADDRESS_RISK"));
        return;
      }

      const rawInput = { address: addressMatch[0], chainId: "8453" };

      const validation = await validateAndEnforcePayment("address-risk", rawInput, addressRiskInputSchema, runtime, options, state);
      if (!validation.valid) {
        callback(createActionResponse("Validation failed: " + validation.error, "X402_ADDRESS_RISK"));
        return;
      }

      const result = await x402Client.callTool("address-risk", validation.parsedInput);
      callback(createActionResponse("Address risk check: " + JSON.stringify(result, null, 2), "X402_ADDRESS_RISK"));
    } catch (error: any) {
      callback(createActionResponse("Address risk check failed: " + error.message, "X402_ADDRESS_RISK"));
    }
  },
};

export const solanaTokenAuditAction: Action = {
  name: "X402_SOLANA_TOKEN_AUDIT",
  description: "Audit Solana SPL token mint (authorities, liquidity, volume, pair info) ($0.05 USDC per call)",
  similes: ["SOLANA_AUDIT", "SPL_AUDIT", "MINT_AUDIT", "SOLANA_TOKEN_CHECK"],
  examples: [
    [
      { user: "user", content: { text: "Audit Solana token mint EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" } },
      { user: "assistant", content: { text: "Auditing Solana token...", action: "X402_SOLANA_TOKEN_AUDIT" } },
    ],
  ],
  validate: async (runtime: IAgentRuntime, message: Memory) => true,
  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state: State,
    options: any,
    callback: HandlerCallback,
  ) => {
    try {
      const text = message.content.text || "";
      const mintMatch = text.match(/[A-Za-z0-9]{32,44}/);
      if (!mintMatch) {
        callback(createActionResponse("Please provide a valid Solana SPL mint address.", "X402_SOLANA_TOKEN_AUDIT"));
        return;
      }

      const rawInput = { mint: mintMatch[0] };

      const validation = await validateAndEnforcePayment("solana-token-audit", rawInput, solanaTokenAuditInputSchema, runtime, options, state);
      if (!validation.valid) {
        callback(createActionResponse("Validation failed: " + validation.error, "X402_SOLANA_TOKEN_AUDIT"));
        return;
      }

      const result = await x402Client.callTool("solana-token-audit", validation.parsedInput);
      callback(createActionResponse("Solana token audit: " + JSON.stringify(result, null, 2), "X402_SOLANA_TOKEN_AUDIT"));
    } catch (error: any) {
      callback(createActionResponse("Solana token audit failed: " + error.message, "X402_SOLANA_TOKEN_AUDIT"));
    }
  },
};

export const securityScanAction: Action = {
  name: "X402_SECURITY_SCAN",
  description: "Deep static security scan for ABIs, files, and GitHub repos (injection, secrets, vulnerabilities) ($0.10 USDC per call)",
  similes: ["SECURITY_AUDIT", "VULN_SCAN", "CODE_SCAN", "INJECTION_CHECK", "SECRET_SCAN"],
  examples: [
    [
      { user: "user", content: { text: "Security scan the repo openzeppelin/openzeppelin-contracts" } },
      { user: "assistant", content: { text: "Running security scan...", action: "X402_SECURITY_SCAN" } },
    ],
  ],
  validate: async (runtime: IAgentRuntime, message: Memory) => true,
  handler: async (
    runtime: IAgentRuntime,
    message: Memory,
    state: State,
    options: any,
    callback: HandlerCallback,
  ) => {
    try {
      const text = message.content.text || "";
      const repoMatch = text.match(/([a-zA-Z0-9-]+\/[a-zA-Z0-9-_.]+)/);

      let rawInput: { abi?: any[]; files?: Array<{path: string; content: string}>; repo?: string } = {};
      if (repoMatch) {
        rawInput.repo = repoMatch[1];
      } else {
        callback(createActionResponse("Please provide a GitHub repo (owner/name) for security scan.", "X402_SECURITY_SCAN"));
        return;
      }

      const validation = await validateAndEnforcePayment("security-scan", rawInput, securityScanInputSchema, runtime, options, state);
      if (!validation.valid) {
        callback(createActionResponse("Validation failed: " + validation.error, "X402_SECURITY_SCAN"));
        return;
      }

      const result = await x402Client.callTool("security-scan", validation.parsedInput);
      callback(createActionResponse("Security scan completed: " + JSON.stringify(result, null, 2), "X402_SECURITY_SCAN"));
    } catch (error: any) {
      callback(createActionResponse("Security scan failed: " + error.message, "X402_SECURITY_SCAN"));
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