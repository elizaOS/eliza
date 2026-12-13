import { z } from "zod";

/**
 * Input schemas for each x402 Audit API tool
 */
export const queryInputSchema = z.object({
  json: z.any().optional(),
  abi: z.array(z.any()).optional(),
  repo: z.string().regex(/^[^/]+\/[^/]+$/).optional(),
}).refine((data) => data.json || data.abi || data.repo, {
  message: "Must provide exactly one of: json, abi, or repo",
});

export const marketPulseInputSchema = z.object({
  symbols: z.array(z.string()).min(1).max(20),
});

export const addressRiskInputSchema = z.object({
  address: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  chainId: z.string().default("8453"),
});

export const solanaTokenAuditInputSchema = z.object({
  mint: z.string(),
});

export const securityScanInputSchema = z.object({
  abi: z.array(z.any()).optional(),
  files: z.array(z.object({
    path: z.string(),
    content: z.string(),
  })).optional(),
  repo: z.string().regex(/^[^/]+\/[^/]+$/).optional(),
});

export type QueryInput = z.infer<typeof queryInputSchema>;
export type MarketPulseInput = z.infer<typeof marketPulseInputSchema>;
export type AddressRiskInput = z.infer<typeof addressRiskInputSchema>;
export type SolanaTokenAuditInput = z.infer<typeof solanaTokenAuditInputSchema>;
export type SecurityScanInput = z.infer<typeof securityScanInputSchema>;