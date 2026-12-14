import { Action, ActionExample, HandlerCallback, IAgentRuntime, Memory, State } from "@elizaos/core";
import { X402AuditApiClient } from "./x402AuditApiClient";
import { X402_AUDIT_API_CONFIG, createConfig } from "./constants";
import { 
  queryInputSchema, 
  marketPulseInputSchema, 
  addressRiskInputSchema, 
  solanaTokenAuditInputSchema, 
  securityScanInputSchema 
} from "./types";

export interface ApprovalToken {
  nonce: string;
  toolName: string;
  amountUsd: number;
  expiresAt: number;
  consumed: boolean;
}

export interface ApprovalTokenStore {
  set(token: ApprovalToken): void;
  get(nonce: string): ApprovalToken | undefined;
  delete(nonce: string): void;
  clear(): void;
}

class InMemoryApprovalTokenStore implements ApprovalTokenStore {
  private store = new Map<string, ApprovalToken>();
  set(token: ApprovalToken): void { this.store.set(token.nonce, token); }
  get(nonce: string): ApprovalToken | undefined { return this.store.get(nonce); }
  delete(nonce: string): void { this.store.delete(nonce); }
  clear(): void { this.store.clear(); }
}

class PersistentApprovalTokenStore implements ApprovalTokenStore {
  private store = new Map<string, ApprovalToken>();
  private filePath: string;
  private loaded = false;
  constructor(filePath: string = "./.x402-approval-tokens.json") { this.filePath = filePath; }
  private async load(): Promise<void> {
    if (this.loaded) return;
    try {
      const fs = await import("fs");
      const path = await import("path");
      const fullPath = path.resolve(this.filePath);
      if (fs.existsSync(fullPath)) {
        const data = fs.readFileSync(fullPath, "utf-8");
        const tokens = JSON.parse(data);
        for (const token of tokens) { if (Date.now() <= token.expiresAt && !token.consumed) this.store.set(token.nonce, token); }
      }
    } catch {}
    this.loaded = true;
  }
  private async save(): Promise<void> {
    try {
      const fs = await import("fs");
      const path = await import("path");
      const fullPath = path.resolve(this.filePath);
      const tokens = Array.from(this.store.values());
      fs.writeFileSync(fullPath, JSON.stringify(tokens, null, 2), "utf-8");
    } catch {}
  }
  async set(token: ApprovalToken): Promise<void> { await this.load(); this.store.set(token.nonce, token); await this.save(); }
  async get(nonce: string): Promise<ApprovalToken | undefined> { await this.load(); return this.store.get(nonce); }
  async delete(nonce: string): Promise<void> { await this.load(); this.store.delete(nonce); await this.save(); }
  async clear(): Promise<void> { await this.load(); this.store.clear(); await this.save(); }
  setSync(token: ApprovalToken): void { this.store.set(token.nonce, token); }
  getSync(nonce: string): ApprovalToken | undefined { return this.store.get(nonce); }
  deleteSync(nonce: string): void { this.store.delete(nonce); }
  clearSync(): void { this.store.clear(); }
}

let approvalTokenStore: ApprovalTokenStore = new InMemoryApprovalTokenStore();

async function initDefaultStore(): Promise<void> {
  try {
    const fs = await import("fs");
    const path = await import("path");
    const testPath = path.resolve("./.x402-approval-tokens.json");
    fs.writeFileSync(testPath, "[]", "utf-8");
    fs.unlinkSync(testPath);
    approvalTokenStore = new PersistentApprovalTokenStore();
  } catch { approvalTokenStore = new InMemoryApprovalTokenStore(); }
}
initDefaultStore();

export function setApprovalTokenStore(store: ApprovalTokenStore): void { approvalTokenStore = store; }
export function getApprovalTokenStore(): ApprovalTokenStore { return approvalTokenStore; }

function generateNonce(): string {
  const array = new Uint8Array(16);
  crypto.getRandomValues(array);
  return Array.from(array, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function createUserApprovalToken(toolName: string, amountUsd: number, ttlMs: number = 5 * 60 * 1000): Promise<{ nonce: string; expiresAt: number }> {
  const nonce = generateNonce();
  const expiresAt = Date.now() + ttlMs;
  const token: ApprovalToken = { nonce, toolName, amountUsd, expiresAt, consumed: false };
  if (typeof approvalTokenStore.set === "function" && approvalTokenStore.set.constructor.name === "AsyncFunction") { await approvalTokenStore.set(token); }
  else { (approvalTokenStore as any).setSync?.(token) ?? approvalTokenStore.set(token); }
  return { nonce, expiresAt };
}

export async function consumeUserApprovalToken(nonce: string, expectedToolName: string, expectedAmountUsd: number): Promise<boolean> {
  const token = await approvalTokenStore.get(nonce);
  if (!token) return false;
  if (token.toolName !== expectedToolName) return false;
  if (Math.abs(token.amountUsd - expectedAmountUsd) > 0.0001) return false;
  if (Date.now() > token.expiresAt) { await approvalTokenStore.delete(nonce); return false; }
  if (token.consumed) return false;
  token.consumed = true;
  await approvalTokenStore.delete(nonce);
  return true;
}

export function createUserApprovalTokenSync(toolName: string, amountUsd: number, ttlMs: number = 5 * 60 * 1000): { nonce: string; expiresAt: number } {
  const nonce = generateNonce();
  const expiresAt = Date.now() + ttlMs;
  const token: ApprovalToken = { nonce, toolName, amountUsd, expiresAt, consumed: false };
  (approvalTokenStore as any).setSync?.(token) ?? approvalTokenStore.set(token);
  return { nonce, expiresAt };
}

export function consumeUserApprovalTokenSync(nonce: string, expectedToolName: string, expectedAmountUsd: number): boolean {
  const token = (approvalTokenStore as any).getSync?.(nonce) ?? approvalTokenStore.get(nonce);
  if (!token) return false;
  if (token.toolName !== expectedToolName) return false;
  if (Math.abs(token.amountUsd - expectedAmountUsd) > 0.0001) return false;
  if (Date.now() > token.expiresAt) { (approvalTokenStore as any).deleteSync?.(nonce) ?? approvalTokenStore.delete(nonce); return false; }
  if (token.consumed) return false;
  token.consumed = true;
  (approvalTokenStore as any).deleteSync?.(nonce) ?? approvalTokenStore.delete(nonce);
  return true;
}

function extractBalancedJSON(text: string): any | null {
  let depth = 0, start = -1, inString = false, escape = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (escape) { escape = false; continue; }
    if (char === "\\" && inString) { escape = true; continue; }
    if (char === '"' && !escape) { inString = !inString; continue; }
    if (!inString) {
      if (char === "{") { if (depth === 0) start = i; depth++; }
      else if (char === "}") { if (depth > 0) { depth--; if (depth === 0 && start >= 0) { const jsonStr = text.substring(start, i + 1); try { return JSON.parse(jsonStr); } catch { return null; } } } }
    }
  }
  return null;
}

const BASE58_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
function isValidSolanaMint(mint: string): boolean { return BASE58_REGEX.test(mint); }

let x402Client: X402AuditApiClient | null = null;
function getClient(): X402AuditApiClient {
  if (!x402Client) { x402Client = new X402AuditApiClient({ baseUrl: X402_AUDIT_API_CONFIG.baseUrl, restBaseUrl: X402_AUDIT_API_CONFIG.restBaseUrl, paymentConfig: X402_AUDIT_API_CONFIG.paymentConfig, tools: X402_AUDIT_API_CONFIG.tools }); }
  return x402Client;
}
function setClient(client: X402AuditApiClient): void { x402Client = client; }
function createActionResponse(text: string, action: string): any { return { text, action, data: {} }; }

async function validateAndEnforcePayment(toolName: string, rawInput: any, schema: any, _runtime: IAgentRuntime, options?: any, state?: State): Promise<{ valid: boolean; parsedInput?: any; error?: string }> {
  const parseResult = schema.safeParse(rawInput);
  if (!parseResult.success) { return { valid: false, error: "Invalid input for " + toolName + ": " + parseResult.error.errors.map(e => e.message).join(", ") }; }
  const client = getClient();
  const toolConfig = client.getToolConfig(toolName);
  if (!toolConfig) { return { valid: false, error: "Tool " + toolName + " not configured" }; }
  const maxAmountUsd = X402_AUDIT_API_CONFIG.paymentConfig.maxAmountUsd;
  const toolAmountUsd = toolConfig.amount / 1000000;
  if (toolAmountUsd > maxAmountUsd) { return { valid: false, error: "Tool " + toolName + " amount ($" + toolAmountUsd.toFixed(2) + ") exceeds maxAmountUsd ($" + maxAmountUsd.toFixed(2) + ")" }; }
  if (X402_AUDIT_API_CONFIG.paymentConfig.confirmationRequired) {
    const hasLLMFlag = (options && (options.confirmation === true || options.confirmed === true)) || (state && state.data && (state.data.confirmation === true || state.data.confirmed === true));
    if (hasLLMFlag) { return { valid: false, error: "Payment confirmation required for " + toolName + " ($" + toolAmountUsd.toFixed(2) + " USDC). LLM-settable flags (options.confirmation, options.confirmed, state.data.confirmation, state.data.confirmed) are NOT accepted. A valid user approval token must be provided via the runtime/user-facing layer." }; }
    const userToken = options?.userApprovalToken;
    if (!userToken || typeof userToken !== "string") { return { valid: false, error: "Payment confirmation required for " + toolName + " ($" + toolAmountUsd.toFixed(2) + " USDC). No user approval token provided. Token must be generated by user-facing code via createUserApprovalToken() and passed in options.userApprovalToken." }; }
    const tokenValid = await consumeUserApprovalToken(userToken, toolName, toolAmountUsd);
    if (!tokenValid) { return { valid: false, error: "Invalid or expired user approval token for " + toolName + " ($" + toolAmountUsd.toFixed(2) + " USDC). Token may be expired, already consumed, or bound to a different tool/amount." }; }
    console.log("[x402-audit-api] Payment CONFIRMED via user approval token for " + toolName + " ($" + toolAmountUsd.toFixed(2) + " USDC)");
  }
  return { valid: true, parsedInput: parseResult.data };
}

export const queryAction: Action = { name: "X402_AUDIT_QUERY", description: "Static JSON/ABI/GitHub repo metadata audit via x402 Audit API ($0.01 USDC per call)", similes: ["AUDIT_JSON", "AUDIT_ABI", "AUDIT_REPO", "CHECK_JSON", "CHECK_ABI", "CHECK_REPO"], examples: [[{ user: "user", content: { text: 'Audit this JSON: {"name": "test", "value": 123}' } }, { user: "assistant", content: { text: "Auditing JSON structure...", action: "X402_AUDIT_QUERY" } }], [{ user: "user", content: { text: "Audit the GitHub repo coinbase/agentkit" } }, { user: "assistant", content: { text: "Auditing GitHub repo coinbase/agentkit...", action: "X402_AUDIT_QUERY" } }]], validate: async (runtime: IAgentRuntime, message: Memory) => true, handler: async (runtime: IAgentRuntime, message: Memory, state: State, options: any, callback: HandlerCallback) => { try { const text = message.content.text || ""; let rawInput: { json?: any; abi?: any; repo?: string } = {}; const jsonObj = extractBalancedJSON(text); if (jsonObj) { rawInput.json = jsonObj; } else { const repoMatch = text.match(/([a-zA-Z0-9-]+\/[a-zA-Z0-9-_.]+)/); if (repoMatch) { rawInput.repo = repoMatch[1]; } else { callback(createActionResponse("Please provide JSON, ABI, or GitHub repo (owner/name) to audit.", "X402_AUDIT_QUERY")); return; } } const validation = await validateAndEnforcePayment("query", rawInput, queryInputSchema, runtime, options, state); if (!validation.valid) { callback(createActionResponse("Validation failed: " + validation.error, "X402_AUDIT_QUERY")); return; } const result = await getClient().callTool("query", validation.parsedInput); callback(createActionResponse("Audit completed: " + JSON.stringify(result, null, 2), "X402_AUDIT_QUERY")); } catch (error: any) { callback(createActionResponse("Audit failed: " + error.message, "X402_AUDIT_QUERY")); } } };

export const marketPulseAction: Action = { name: "X402_MARKET_PULSE", description: "Get real-time Binance Spot market data for symbols ($0.01 USDC per call)", similes: ["MARKET_DATA", "PRICE_CHECK", "CRYPTO_PRICES", "BINANCE_PULSE"], examples: [[{ user: "user", content: { text: "Get market pulse for BTCUSDC, ETHUSDC, SOLUSDC" } }, { user: "assistant", content: { text: "Fetching market pulse...", action: "X402_MARKET_PULSE" } }]], validate: async (runtime: IAgentRuntime, message: Memory) => true, handler: async (runtime: IAgentRuntime, message: Memory, state: State, options: any, callback: HandlerCallback) => { try { const text = message.content.text || ""; const symbols = text.match(/[A-Z]{3,10}(USDC|USDT|BUSD)/g) || ["BTCUSDC", "ETHUSDC", "SOLUSDC"]; const rawInput = { symbols }; const validation = await validateAndEnforcePayment("market-pulse", rawInput, marketPulseInputSchema, runtime, options, state); if (!validation.valid) { callback(createActionResponse("Validation failed: " + validation.error, "X402_MARKET_PULSE")); return; } const result = await getClient().callTool("market-pulse", validation.parsedInput); callback(createActionResponse("Market pulse: " + JSON.stringify(result, null, 2), "X402_MARKET_PULSE")); } catch (error: any) { callback(createActionResponse("Market pulse failed: " + error.message, "X402_MARKET_PULSE")); } } };

export const addressRiskAction: Action = { name: "X402_ADDRESS_RISK", description: "Check EVM token risk (honeypot, taxes, proxy, ownership) via GoPlus ($0.02 USDC per call)", similes: ["TOKEN_RISK", "HONEYPOT_CHECK", "ADDRESS_SECURITY", "TOKEN_SAFETY"], examples: [[{ user: "user", content: { text: "Check risk for 0xA0b86a33E6441b8C450505c1b9E3A4C5F1d0F0D9" } }, { user: "assistant", content: { text: "Checking address risk...", action: "X402_ADDRESS_RISK" } }]], validate: async (runtime: IAgentRuntime, message: Memory) => true, handler: async (runtime: IAgentRuntime, message: Memory, state: State, options: any, callback: HandlerCallback) => { try { const text = message.content.text || ""; const addressMatch = text.match(/0x[a-fA-F0-9]{40}/); if (!addressMatch) { callback(createActionResponse("Please provide a valid Ethereum address (0x...).", "X402_ADDRESS_RISK")); return; } const rawInput = { address: addressMatch[0], chainId: "8453" }; const validation = await validateAndEnforcePayment("address-risk", rawInput, addressRiskInputSchema, runtime, options, state); if (!validation.valid) { callback(createActionResponse("Validation failed: " + validation.error, "X402_ADDRESS_RISK")); return; } const result = await getClient().callTool("address-risk", validation.parsedInput); callback(createActionResponse("Address risk check: " + JSON.stringify(result, null, 2), "X402_ADDRESS_RISK")); } catch (error: any) { callback(createActionResponse("Address risk check failed: " + error.message, "X402_ADDRESS_RISK")); } } };

export const solanaTokenAuditAction: Action = { name: "X402_SOLANA_TOKEN_AUDIT", description: "Audit Solana SPL token mint (authorities, liquidity, volume, pair info) ($0.05 USDC per call)", similes: ["SOLANA_AUDIT", "SPL_AUDIT", "MINT_AUDIT", "SOLANA_TOKEN_CHECK"], examples: [[{ user: "user", content: { text: "Audit Solana token mint EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" } }, { user: "assistant", content: { text: "Auditing Solana token...", action: "X402_SOLANA_TOKEN_AUDIT" } }]], validate: async (runtime: IAgentRuntime, message: Memory) => true, handler: async (runtime: IAgentRuntime, message: Memory, state: State, options: any, callback: HandlerCallback) => { try { const text = message.content.text || ""; const mintMatch = text.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/); if (!mintMatch || !isValidSolanaMint(mintMatch[0])) { callback(createActionResponse("Please provide a valid Solana SPL mint address (base58, 32-44 chars).", "X402_SOLANA_TOKEN_AUDIT")); return; } const rawInput = { mint: mintMatch[0] }; const validation = await validateAndEnforcePayment("solana-token-audit", rawInput, solanaTokenAuditInputSchema, runtime, options, state); if (!validation.valid) { callback(createActionResponse("Validation failed: " + validation.error, "X402_SOLANA_TOKEN_AUDIT")); return; } const result = await getClient().callTool("solana-token-audit", validation.parsedInput); callback(createActionResponse("Solana token audit: " + JSON.stringify(result, null, 2), "X402_SOLANA_TOKEN_AUDIT")); } catch (error: any) { callback(createActionResponse("Solana token audit failed: " + error.message, "X402_SOLANA_TOKEN_AUDIT")); } } };

export const securityScanAction: Action = { name: "X402_SECURITY_SCAN", description: "Deep static security scan for ABIs, files, and GitHub repos (injection, secrets, vulnerabilities) ($0.10 USDC per call)", similes: ["SECURITY_AUDIT", "VULN_SCAN", "CODE_SCAN", "INJECTION_CHECK", "SECRET_SCAN"], examples: [[{ user: "user", content: { text: "Security scan the repo openzeppelin/openzeppelin-contracts" } }, { user: "assistant", content: { text: "Running security scan...", action: "X402_SECURITY_SCAN" } }]], validate: async (runtime: IAgentRuntime, message: Memory) => true, handler: async (runtime: IAgentRuntime, message: Memory, state: State, options: any, callback: HandlerCallback) => { try { const text = message.content.text || ""; const repoMatch = text.match(/([a-zA-Z0-9-]+\/[a-zA-Z0-9-_.]+)/); const jsonObj = extractBalancedJSON(text); let rawInput: { abi?: any[]; files?: Array<{path: string; content: string}>; repo?: string } = {}; if (jsonObj) { if (Array.isArray(jsonObj) && jsonObj.every(item => item && typeof item === "object" && "type" in item)) { rawInput.abi = jsonObj; } else if (jsonObj.files && Array.isArray(jsonObj.files)) { rawInput.files = jsonObj.files; } else { rawInput = { ...rawInput, ...jsonObj }; } } if (repoMatch) { rawInput.repo = repoMatch[1]; } if (!rawInput.abi && !rawInput.files && !rawInput.repo) { callback(createActionResponse("Please provide a GitHub repo (owner/name), ABI array, or files array for security scan.", "X402_SECURITY_SCAN")); return; } const validation = await validateAndEnforcePayment("security-scan", rawInput, securityScanInputSchema, runtime, options, state); if (!validation.valid) { callback(createActionResponse("Validation failed: " + validation.error, "X402_SECURITY_SCAN")); return; } const result = await getClient().callTool("security-scan", validation.parsedInput); callback(createActionResponse("Security scan completed: " + JSON.stringify(result, null, 2), "X402_SECURITY_SCAN")); } catch (error: any) { callback(createActionResponse("Security scan failed: " + error.message, "X402_SECURITY_SCAN")); } } };

export const x402AuditApiActions = [ queryAction, marketPulseAction, addressRiskAction, solanaTokenAuditAction, securityScanAction ];

export { validateAndEnforcePayment, createUserApprovalToken, consumeUserApprovalToken, createUserApprovalTokenSync, consumeUserApprovalTokenSync, setApprovalTokenStore, getApprovalTokenStore, getClient, setClient, extractBalancedJSON, isValidSolanaMint };
