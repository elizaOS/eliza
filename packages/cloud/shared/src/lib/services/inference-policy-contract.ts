import type { InferenceAdmissionSnapshot } from "./inference-auth-cache";
import { isOrganizationPolicyStamp } from "./organization-policy-stamp";
export const exposureOwnerPrefix = "public-inference-exposure:v1:";
export const exposureRoute = "/public-inference-exposure";
export const exposureDayMs = 86_400_000;

/** Private policy projection and stable rate-counter identity shared by Worker callers and the organization authority. */
export interface InferenceBudgetPolicy {
  organizationId: string;
  enabled: boolean;
  /** Independent rate-only delegation; never grants authority to spend. */
  rateEnabled?: boolean;
  epoch: string;
  policyGeneration: string;
  validUntil: number;
  rateLimits: {
    completionsRpm: number;
    embeddingsRpm: number;
    standardRpm: number;
    strictRpm: number;
  };
}

export function isInferenceBudgetPolicy(value: unknown): value is InferenceBudgetPolicy {
  if (value === null || typeof value !== "object") return false;
  const p = value as Partial<InferenceBudgetPolicy>;
  return (
    typeof p.organizationId === "string" &&
    p.organizationId.length > 0 &&
    typeof p.enabled === "boolean" &&
    (p.rateEnabled === undefined || typeof p.rateEnabled === "boolean") &&
    typeof p.epoch === "string" &&
    /^(0|[1-9]\d*)$/.test(p.epoch) &&
    typeof p.policyGeneration === "string" &&
    /^(0|[1-9]\d*)$/.test(p.policyGeneration) &&
    Number.isSafeInteger(p.validUntil) &&
    (p.validUntil ?? 0) > 0 &&
    p.rateLimits !== undefined &&
    p.rateLimits !== null &&
    typeof p.rateLimits === "object" &&
    [
      p.rateLimits.completionsRpm,
      p.rateLimits.embeddingsRpm,
      p.rateLimits.standardRpm,
      p.rateLimits.strictRpm,
    ].every((rate) => Number.isSafeInteger(rate) && rate > 0)
  );
}

/** Stable existing counter owner; policy admission must never reset its windows. */
export const INFERENCE_RATE_LIMIT_GATE_PREFIX = "rate-limit:v2:";

export type InferencePolicyMutationObservation =
  | { state: "absent" }
  | { state: "applied" | "complete"; fenceToken: string; epoch: string };

export function isInferenceAdmissionSnapshot(value: unknown): value is InferenceAdmissionSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<InferenceAdmissionSnapshot>;
  const balance = candidate.balance;
  const rateLimits = candidate.rateLimits;
  return (
    isOrganizationPolicyStamp(candidate.authority) &&
    (candidate.fundedBudget === undefined || isInferenceBudgetPolicy(candidate.fundedBudget)) &&
    (candidate.ratePolicy === undefined ||
      (isInferenceBudgetPolicy(candidate.ratePolicy) &&
        candidate.ratePolicy.rateEnabled === true &&
        candidate.ratePolicy.policyGeneration === candidate.authority?.generation)) &&
    typeof candidate.subscriptionFunded === "boolean" &&
    Boolean(balance) &&
    typeof balance?.balanceUsd === "number" &&
    Number.isFinite(balance.balanceUsd) &&
    typeof balance.balanceAt === "number" &&
    Number.isFinite(balance.balanceAt) &&
    typeof balance.balanceRevision === "string" &&
    /^(0|[1-9]\d*)$/.test(balance.balanceRevision) &&
    Boolean(rateLimits) &&
    Number.isSafeInteger(rateLimits?.completionsRpm) &&
    (rateLimits?.completionsRpm ?? 0) > 0 &&
    Number.isSafeInteger(rateLimits?.embeddingsRpm) &&
    (rateLimits?.embeddingsRpm ?? 0) > 0 &&
    Number.isSafeInteger(rateLimits?.standardRpm) &&
    (rateLimits?.standardRpm ?? 0) > 0 &&
    Number.isSafeInteger(rateLimits?.strictRpm) &&
    (rateLimits?.strictRpm ?? 0) > 0 &&
    (candidate.billingHold === undefined || typeof candidate.billingHold === "boolean") &&
    (candidate.funding === undefined ||
      (typeof candidate.funding === "object" &&
        candidate.funding !== null &&
        typeof candidate.funding.balanceUsd === "number" &&
        Number.isFinite(candidate.funding.balanceUsd) &&
        candidate.funding.balanceUsd >= 0 &&
        typeof candidate.funding.balanceRevision === "string" &&
        /^(0|[1-9]\d*)$/.test(candidate.funding.balanceRevision)))
  );
}
