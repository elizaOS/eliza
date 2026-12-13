import { wrapFetchWithPayment } from "@x402/fetch";
import { createWalletClient, http, formatUnits } from "viem";
import { base } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { env } from "@elizaos/core";

export interface X402PaymentConfig {
  network: string;
  asset: string;
  payTo: string;
  maxAmountUsd: number;
  confirmationRequired: boolean;
}

export interface X402ToolConfig {
  name: string;
  amount: number;
  description: string;
  restEndpoint: string;
}

export class X402AuditApiClient {
  private baseUrl: string;
  private restBaseUrl: string;
  private paymentConfig: X402PaymentConfig;
  private tools: X402ToolConfig[];
  private walletClient: any = null;

  constructor(config: {
    baseUrl: string;
    restBaseUrl: string;
    paymentConfig: X402PaymentConfig;
    tools: X402ToolConfig[];
  }) {
    this.baseUrl = config.baseUrl;
    this.restBaseUrl = config.restBaseUrl;
    this.paymentConfig = config.paymentConfig;
    this.tools = config.tools;
  }

  /**
   * Initialize wallet client for x402 payments
   * Requires EVM_PRIVATE_KEY in environment
   */
  async initializeWallet(): Promise<void> {
    const privateKey = env.EVM_PRIVATE_KEY;
    if (!privateKey) {
      throw new Error("EVM_PRIVATE_KEY environment variable required for x402 payments");
    }

    const account = privateKeyToAccount(`0x${privateKey}`);
    this.walletClient = createWalletClient({
      account,
      chain: base,
      transport: http(),
    });
  }

  /**
   * Get available tools for this service
   */
  getAvailableTools(): Array<{ name: string; amount: number; description: string }> {
    return this.tools.map((t) => ({
      name: t.name,
      amount: t.amount,
      description: t.description,
    }));
  }

  /**
   * Get tool configuration by name
   */
  getToolConfig(name: string): X402ToolConfig | undefined {
    return this.tools.find((t) => t.name === name);
  }

  /**
   * Call a tool via REST endpoint with x402 payment handling
   * Uses @x402/fetch to handle 402 challenges automatically
   */
  async callTool(toolName: string, parameters: Record<string, any>): Promise<any> {
    const tool = this.tools.find((t) => t.name === toolName);
    if (!tool) {
      throw new Error(`Tool ${toolName} not found in x402 Audit API`);
    }

    if (!this.walletClient) {
      await this.initializeWallet();
    }

    const payFetch = wrapFetchWithPayment(fetch, this.walletClient);
    const url = `${this.restBaseUrl}${tool.restEndpoint}`;

    const response = await payFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
      },
      body: JSON.stringify({ ...parameters }),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`x402 Audit API error: ${response.status} - ${error}`);
    }

    return await response.json();
  }

  /**
   * Call a tool via MCP bridge with x402 payment
   * Uses the MCP tools/call endpoint with EIP-3009 payment
   */
  async callToolViaMCP(toolName: string, parameters: Record<string, any>): Promise<any> {
    const tool = this.tools.find((t) => t.name === toolName);
    if (!tool) {
      throw new Error(`Tool ${toolName} not found in x402 Audit API`);
    }

    if (!this.walletClient) {
      await this.initializeWallet();
    }

    const payFetch = wrapFetchWithPayment(fetch, this.walletClient);
    const url = "https://x402-mcp-bridge.mud-decimal-451.workers.dev/mcp";

    const response = await payFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "mcp-protocol-version": "2024-11-05",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: toolName,
          arguments: parameters,
        },
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`x402 MCP Bridge error: ${response.status} - ${error}`);
    }

    return await response.json();
  }
}