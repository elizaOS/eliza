import { describe, it, expect, vi, beforeEach } from "vitest";
import { X402_AUDIT_API_CONFIG } from "./constants";
import { 
  queryInputSchema, 
  marketPulseInputSchema, 
  addressRiskInputSchema, 
  solanaTokenAuditInputSchema, 
  securityScanInputSchema 
} from "./types";
import { X402AuditApiClient } from "./x402AuditApiClient";

// Mock fetch for testing
const mockFetch = vi.fn();
global.fetch = mockFetch;

describe("x402-audit-api plugin", () => {
  let client: X402AuditApiClient;

  beforeEach(() => {
    vi.clearAllMocks();
    client = new X402AuditApiClient({
      baseUrl: X402_AUDIT_API_CONFIG.baseUrl,
      restBaseUrl: X402_AUDIT_API_CONFIG.restBaseUrl,
      paymentConfig: X402_AUDIT_API_CONFIG.paymentConfig,
      tools: X402_AUDIT_API_CONFIG.tools,
    });
  });

  describe("Configuration", () => {
    it("should have correct payment config", () => {
      expect(X402_AUDIT_API_CONFIG.paymentConfig.network).toBe("eip155:8453");
      expect(X402_AUDIT_API_CONFIG.paymentConfig.asset).toBe("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
      expect(X402_AUDIT_API_CONFIG.paymentConfig.payTo).toBe("0x86AC907eaB1a45A7c1d8c5Fe5264e72C017378fE");
      expect(X402_AUDIT_API_CONFIG.paymentConfig.maxAmountUsd).toBe(1.0);
      expect(X402_AUDIT_API_CONFIG.paymentConfig.confirmationRequired).toBe(true);
    });

    it("should have all 5 tools configured", () => {
      expect(X402_AUDIT_API_CONFIG.tools).toHaveLength(5);
      const toolNames = X402_AUDIT_API_CONFIG.tools.map(t => t.name);
      expect(toolNames).toEqual([
        "query",
        "market-pulse",
        "address-risk",
        "solana-token-audit",
        "security-scan"
      ]);
    });

    it("should have correct tool amounts in USDC base units", () => {
      const toolAmounts = X402_AUDIT_API_CONFIG.tools.reduce((acc, t) => {
        acc[t.name] = t.amount;
        return acc;
      }, {} as Record<string, number>);

      expect(toolAmounts["query"]).toBe(10000);
      expect(toolAmounts["market-pulse"]).toBe(10000);
      expect(toolAmounts["address-risk"]).toBe(20000);
      expect(toolAmounts["solana-token-audit"]).toBe(50000);
      expect(toolAmounts["security-scan"]).toBe(100000);
    });

    it("no tool should exceed maxAmountUsd", () => {
      const maxAmountUsd = X402_AUDIT_API_CONFIG.paymentConfig.maxAmountUsd;
      X402_AUDIT_API_CONFIG.tools.forEach(tool => {
        const toolAmountUsd = tool.amount / 1000000;
        expect(toolAmountUsd).toBeLessThanOrEqual(maxAmountUsd);
      });
    });
  });

  describe("Zod Input Validation", () => {
    it("queryInputSchema should validate json input", () => {
      const result = queryInputSchema.safeParse({ json: { test: "value" } });
      expect(result.success).toBe(true);
    });

    it("queryInputSchema should validate abi input", () => {
      const result = queryInputSchema.safeParse({ abi: [{ type: "function", name: "test" }] });
      expect(result.success).toBe(true);
    });

    it("queryInputSchema should validate repo input", () => {
      const result = queryInputSchema.safeParse({ repo: "owner/repo" });
      expect(result.success).toBe(true);
    });

    it("queryInputSchema should reject empty input", () => {
      const result = queryInputSchema.safeParse({});
      expect(result.success).toBe(false);
    });

    it("queryInputSchema should reject invalid repo format", () => {
      const result = queryInputSchema.safeParse({ repo: "invalid" });
      expect(result.success).toBe(false);
    });

    it("marketPulseInputSchema should validate symbols array", () => {
      const result = marketPulseInputSchema.safeParse({ symbols: ["BTCUSDC", "ETHUSDC"] });
      expect(result.success).toBe(true);
    });

    it("marketPulseInputSchema should reject empty symbols", () => {
      const result = marketPulseInputSchema.safeParse({ symbols: [] });
      expect(result.success).toBe(false);
    });

    it("marketPulseInputSchema should reject too many symbols", () => {
      const symbols = Array(21).fill("BTCUSDC");
      const result = marketPulseInputSchema.safeParse({ symbols });
      expect(result.success).toBe(false);
    });

    it("addressRiskInputSchema should validate valid address", () => {
      const result = addressRiskInputSchema.safeParse({ address: "0xA0b86a33E6441b8C450505c1b9E3A4C5F1d0F0D9" });
      expect(result.success).toBe(true);
      expect(result.data.chainId).toBe("8453");
    });

    it("addressRiskInputSchema should reject invalid address", () => {
      const result = addressRiskInputSchema.safeParse({ address: "0xinvalid" });
      expect(result.success).toBe(false);
    });

    it("solanaTokenAuditInputSchema should validate mint", () => {
      const result = solanaTokenAuditInputSchema.safeParse({ mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" });
      expect(result.success).toBe(true);
    });

    it("securityScanInputSchema should validate repo input", () => {
      const result = securityScanInputSchema.safeParse({ repo: "owner/repo" });
      expect(result.success).toBe(true);
    });

    it("securityScanInputSchema should validate abi input", () => {
      const result = securityScanInputSchema.safeParse({ abi: [{ type: "function" }] });
      expect(result.success).toBe(true);
    });

    it("securityScanInputSchema should validate files input", () => {
      const result = securityScanInputSchema.safeParse({ 
        files: [{ path: "test.sol", content: "pragma solidity ^0.8.0;" }] 
      });
      expect(result.success).toBe(true);
    });
  });

  describe("X402AuditApiClient", () => {
    it("should return available tools", () => {
      const tools = client.getAvailableTools();
      expect(tools).toHaveLength(5);
      expect(tools.map(t => t.name)).toEqual([
        "query",
        "market-pulse",
        "address-risk",
        "solana-token-audit",
        "security-scan"
      ]);
    });

    it("should return tool config by name", () => {
      const tool = client.getToolConfig("query");
      expect(tool).toBeDefined();
      expect(tool.name).toBe("query");
      expect(tool.amount).toBe(10000);
    });

    it("should return undefined for unknown tool", () => {
      const tool = client.getToolConfig("unknown");
      expect(tool).toBeUndefined();
    });
  });

  describe("User Approval Token System", () => {
    // Import the token functions
    const { createUserApprovalToken, consumeUserApprovalToken } = await import("./actions");

    beforeEach(() => {
      // Clear token store between tests
      const { approvalTokenStore } = await import("./actions");
      approvalTokenStore.clear();
    });

    it("createUserApprovalToken should generate valid nonce and expiresAt", () => {
      const { nonce, expiresAt } = createUserApprovalToken("query", 0.01);
      expect(nonce).toBeDefined();
      expect(typeof nonce).toBe("string");
      expect(nonce.length).toBe(32); // 16 bytes = 32 hex chars
      expect(expiresAt).toBeGreaterThan(Date.now());
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + 5 * 60 * 1000 + 1000); // ~5 min + buffer
    });

    it("consumeUserApprovalToken should accept valid token", () => {
      const { nonce } = createUserApprovalToken("query", 0.01);
      const result = consumeUserApprovalToken(nonce, "query", 0.01);
      expect(result).toBe(true);
    });

    it("consumeUserApprovalToken should reject replay (already consumed)", () => {
      const { nonce } = createUserApprovalToken("query", 0.01);
      expect(consumeUserApprovalToken(nonce, "query", 0.01)).toBe(true); // first use
      expect(consumeUserApprovalToken(nonce, "query", 0.01)).toBe(false); // replay
    });

    it("consumeUserApprovalToken should reject token for different tool", () => {
      const { nonce } = createUserApprovalToken("query", 0.01);
      expect(consumeUserApprovalToken(nonce, "security-scan", 0.05)).toBe(false);
    });

    it("consumeUserApprovalToken should reject token for different amount", () => {
      const { nonce } = createUserApprovalToken("query", 0.01);
      expect(consumeUserApprovalToken(nonce, "query", 0.10)).toBe(false);
    });

    it("consumeUserApprovalToken should reject expired token", () => {
      // Create token with negative TTL (already expired)
      const { nonce } = createUserApprovalToken("query", 0.01, -1000);
      expect(consumeUserApprovalToken(nonce, "query", 0.01)).toBe(false);
    });

    it("consumeUserApprovalToken should reject unknown nonce", () => {
      expect(consumeUserApprovalToken("unknown-nonce-1234567890123456", "query", 0.01)).toBe(false);
    });
  });

  describe("Confirmation Blocking (Legacy LLM Flags)", () => {
    it("validateAndEnforcePayment should reject when options.confirmation=true (LLM flag)", async () => {
      const { validateAndEnforcePayment } = await import("./actions");
      const { queryInputSchema } = await import("./types");
      
      const result = await validateAndEnforcePayment(
        "query",
        { json: { test: "value" } },
        queryInputSchema,
        {} as any,
        { confirmation: true }, // LLM-settable flag
        undefined
      );
      
      expect(result.valid).toBe(false);
      expect(result.error).toContain("LLM-settable flags");
      expect(result.error).toContain("NOT accepted");
    });

    it("validateAndEnforcePayment should reject when options.confirmed=true (LLM flag)", async () => {
      const { validateAndEnforcePayment } = await import("./actions");
      const { queryInputSchema } = await import("./types");
      
      const result = await validateAndEnforcePayment(
        "query",
        { json: { test: "value" } },
        queryInputSchema,
        {} as any,
        { confirmed: true }, // LLM-settable flag
        undefined
      );
      
      expect(result.valid).toBe(false);
      expect(result.error).toContain("LLM-settable flags");
    });

    it("validateAndEnforcePayment should reject when state.data.confirmation=true (LLM flag)", async () => {
      const { validateAndEnforcePayment } = await import("./actions");
      const { queryInputSchema } = await import("./types");
      
      const result = await validateAndEnforcePayment(
        "query",
        { json: { test: "value" } },
        queryInputSchema,
        {} as any,
        {},
        { data: { confirmation: true } } as any // LLM-settable flag
      );
      
      expect(result.valid).toBe(false);
      expect(result.error).toContain("LLM-settable flags");
    });

    it("validateAndEnforcePayment should reject when state.data.confirmed=true (LLM flag)", async () => {
      const { validateAndEnforcePayment } = await import("./actions");
      const { queryInputSchema } = await import("./types");
      
      const result = await validateAndEnforcePayment(
        "query",
        { json: { test: "value" } },
        queryInputSchema,
        {} as any,
        {},
        { data: { confirmed: true } } as any // LLM-settable flag
      );
      
      expect(result.valid).toBe(false);
      expect(result.error).toContain("LLM-settable flags");
    });
  });

  describe("User Approval Token Validation", () => {
    it("validateAndEnforcePayment should reject when no userApprovalToken provided", async () => {
      const { validateAndEnforcePayment } = await import("./actions");
      const { queryInputSchema } = await import("./types");
      
      const result = await validateAndEnforcePayment(
        "query",
        { json: { test: "value" } },
        queryInputSchema,
        {} as any,
        {}, // no token
        undefined
      );
      
      expect(result.valid).toBe(false);
      expect(result.error).toContain("No user approval token provided");
    });

    it("validateAndEnforcePayment should accept valid userApprovalToken", async () => {
      const { validateAndEnforcePayment, createUserApprovalToken } = await import("./actions");
      const { queryInputSchema } = await import("./types");
      
      const { nonce } = createUserApprovalToken("query", 0.01);
      
      const result = await validateAndEnforcePayment(
        "query",
        { json: { test: "value" } },
        queryInputSchema,
        {} as any,
        { userApprovalToken: nonce },
        undefined
      );
      
      expect(result.valid).toBe(true);
      expect(result.parsedInput).toEqual({ json: { test: "value" } });
    });

    it("validateAndEnforcePayment should reject replay of same token", async () => {
      const { validateAndEnforcePayment, createUserApprovalToken } = await import("./actions");
      const { queryInputSchema } = await import("./types");
      
      const { nonce } = createUserApprovalToken("query", 0.01);
      
      // First use - should succeed
      const result1 = await validateAndEnforcePayment(
        "query",
        { json: { test: "value1" } },
        queryInputSchema,
        {} as any,
        { userApprovalToken: nonce },
        undefined
      );
      expect(result1.valid).toBe(true);
      
      // Second use (replay) - should fail
      const result2 = await validateAndEnforcePayment(
        "query",
        { json: { test: "value2" } },
        queryInputSchema,
        {} as any,
        { userApprovalToken: nonce },
        undefined
      );
      expect(result2.valid).toBe(false);
      expect(result2.error).toContain("already consumed");
    });

    it("validateAndEnforcePayment should reject token bound to different tool", async () => {
      const { validateAndEnforcePayment, createUserApprovalToken } = await import("./actions");
      const { queryInputSchema, securityScanInputSchema } = await import("./types");
      
      const { nonce } = createUserApprovalToken("query", 0.01);
      
      // Try to use query token for security-scan
      const result = await validateAndEnforcePayment(
        "security-scan",
        { repo: "owner/repo" },
        securityScanInputSchema,
        {} as any,
        { userApprovalToken: nonce },
        undefined
      );
      
      expect(result.valid).toBe(false);
      expect(result.error).toContain("different tool");
    });

    it("validateAndEnforcePayment should reject token bound to different amount", async () => {
      const { validateAndEnforcePayment, createUserApprovalToken } = await import("./actions");
      const { queryInputSchema, securityScanInputSchema } = await import("./types");
      
      // Token for query ($0.01)
      const { nonce } = createUserApprovalToken("query", 0.01);
      
      // Try to use for security-scan ($0.10) - different amount
      const result = await validateAndEnforcePayment(
        "security-scan",
        { repo: "owner/repo" },
        securityScanInputSchema,
        {} as any,
        { userApprovalToken: nonce },
        undefined
      );
      
      expect(result.valid).toBe(false);
      expect(result.error).toContain("different tool");
    });
  });
});