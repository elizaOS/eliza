/** Bridges the existing chat billing callbacks to paired app allowance and developer infrastructure funding. */
import { ElizaError } from "@elizaos/core";
import Decimal from "decimal.js";
import { appsRepository } from "../../db/repositories/apps";
import { ApiError } from "../api/cloud-worker-errors";
import { AppDelegationError } from "./app-delegation";
import {
  type AppInferenceFundingActor,
  type AppInferenceFundingRequest,
  appInferenceFundingService,
} from "./app-inference-funding";
import type { CreditReconciliationResult } from "./credits";
import { loadInferenceAdmissionSnapshot } from "./inference-admission-snapshot";
import { resolveInferenceAuthContext } from "./inference-auth-context";
import type { ReadonlyInferenceScope } from "./readonly-inference";

/** Verified delegated customer identity; developer authority is resolved separately by inference authentication. */
export interface AppInferenceDelegatedActor
  extends Omit<AppInferenceFundingActor, "developerOrganizationId"> {
  /** Revalidates revocable registered-client and delegated-user authority immediately before dispatch. */
  revalidate(): Promise<void>;
}

/** App funding always verifies the current key binding on the primary, independently of optional auth caches. */
export async function appInferenceDeveloperScope(apiKeyId: string | null): Promise<string | null> {
  return apiKeyId ? ((await appsRepository.findByApiKeyIdForWrite(apiKeyId))?.id ?? null) : null;
}

function money(cost: number): string {
  if (!Number.isFinite(cost) || cost < 0)
    throw new ElizaError("Inference cost must be a finite nonnegative amount", {
      code: "APP_INFERENCE_AMOUNT",
    });
  return new Decimal(cost).toDecimalPlaces(6, Decimal.ROUND_CEIL).toFixed(6);
}

export async function admitAppSubscriptionInference(input: {
  actor: AppInferenceDelegatedActor;
  developerOrganizationId: string;
  developerAppScopeId: string | null;
  logicalOperationId: string;
  requestDigest: string;
  estimatedCostUsd: number;
  revalidateDeveloperCredential(): Promise<void>;
}) {
  if (input.developerAppScopeId !== input.actor.appId)
    throw new ElizaError("Inference requires the developer credential registered to this app", {
      code: "APP_INFERENCE_DEVELOPER_SCOPE",
    });
  money(input.estimatedCostUsd);
  const request: AppInferenceFundingRequest = {
    actor: {
      appId: input.actor.appId,
      billingAccountId: input.actor.billingAccountId,
      productFamilyKey: input.actor.productFamilyKey,
      environment: input.actor.environment,
      developerOrganizationId: input.developerOrganizationId,
      actorUserId: input.actor.actorUserId,
    },
    logicalOperationId: input.logicalOperationId,
    requestDigest: input.requestDigest,
    estimatedAmountUsd: money(Math.max(input.estimatedCostUsd, 0.000001)),
  };
  const funding = await appInferenceFundingService.reserve(request);
  if (!funding.dispatchGranted)
    throw new ElizaError(
      funding.status === "reserved"
        ? "This inference operation has already been admitted; its provider outcome is pending reconciliation"
        : "This inference operation has already completed",
      {
        code:
          funding.status === "reserved"
            ? "APP_INFERENCE_OUTCOME_UNKNOWN"
            : "APP_INFERENCE_OPERATION_COMPLETE",
      },
    );
  let dispatched = false;
  let dispatchClaimed = false;
  async function settle(actualCost: number): Promise<CreditReconciliationResult> {
    const actual = money(actualCost);
    const result =
      actualCost === 0
        ? await appInferenceFundingService.release(request)
        : await appInferenceFundingService.settle({ ...request, actualAmountUsd: actual });
    return {
      reservedAmount: Number(funding.reservedAmountUsd),
      actualCost: Number(actual),
      collectedAmount: Number(result.collectedAmountUsd),
      reservationTransactionId: result.infrastructureDebitTransactionId,
      settlementTransactionIds: [
        result.infrastructureDebitTransactionId,
        ...(result.infrastructureRefundTransactionId
          ? [result.infrastructureRefundTransactionId]
          : []),
      ],
      adjustmentType:
        result.uncollectedOverageUsd !== "0.000000"
          ? "uncollected_overage"
          : result.infrastructureRefundTransactionId
            ? "refund"
            : "none",
    };
  }
  return {
    settle,
    /** Unknown accepted usage retains both reservations until an authoritative actual outcome arrives. */
    settleUnknown: async (): Promise<CreditReconciliationResult | null> =>
      dispatched ? null : settle(0),
    markProviderDispatched: async () => {
      if (dispatchClaimed)
        throw new ElizaError("This inference operation has already claimed provider dispatch", {
          code: "APP_INFERENCE_OUTCOME_UNKNOWN",
        });
      // Claim synchronously before revocation checks yield so concurrent callbacks cannot both dispatch.
      dispatchClaimed = true;
      try {
        await input.actor.revalidate();
      } catch (cause) {
        // error-policy:J2 Preserve the revocation failure while exposing a safe typed inference denial.
        throw new ElizaError("App delegation is no longer authorized for inference", {
          code: "APP_INFERENCE_DELEGATION_REVOKED",
          cause,
        });
      }
      await input.revalidateDeveloperCredential();
      await appInferenceFundingService.assertDispatchCurrent(request);
      dispatched = true;
    },
  };
}

export function applicationInferenceScope({
  id,
  authorize,
}: ReadonlyInferenceScope): ReadonlyInferenceScope {
  return {
    id,
    async authorize() {
      try {
        return await authorize();
      } catch (error) {
        const status =
          error instanceof AppDelegationError
            ? error.status
            : error instanceof ElizaError && error.code.startsWith("APP_BILLING_")
              ? 403
              : appInferenceErrorResponse(error)?.status;
        if (status === 401 || status === 402 || status === 403)
          throw new ApiError(
            status,
            undefined,
            "Application inference is unavailable for this account.",
          );
        throw error;
      }
    },
  };
}

export async function readOnlyApplicationAuthority(
  developerRequest: Request,
  selection: Omit<AppInferenceFundingActor, "developerOrganizationId">,
  credentialExpiresAt: number,
) {
  const result = await resolveInferenceAuthContext(developerRequest, { forceAuthoritative: true });
  const ctx = result.kind === "authorized" ? result.ctx : undefined;
  if (
    !ctx ||
    ctx.apiKeyId === null ||
    (await appInferenceDeveloperScope(ctx.apiKeyId)) !== selection.appId
  )
    throw new ElizaError("The developer credential does not authorize this application", {
      code: "APP_INFERENCE_DEVELOPER_SCOPE",
    });
  const admission = ctx.admission ?? (await loadInferenceAdmissionSnapshot(ctx.orgId));
  if (admission.billingHold !== false)
    throw new ElizaError("The developer funding projection is unavailable", {
      code: "APP_INFERENCE_PROJECTION_UNAVAILABLE",
    });
  const { appId, billingAccountId, productFamilyKey, environment, actorUserId } = selection;
  const actor = {
    appId,
    billingAccountId,
    productFamilyKey,
    environment,
    actorUserId,
    developerOrganizationId: ctx.orgId,
  };
  const budget = await appInferenceFundingService.available(actor);
  const availableUsd = Math.min(admission.balance.balanceUsd, budget.availableUsd);
  const expiresAt = Math.min(
    credentialExpiresAt,
    budget.expiresAt,
    ctx.apiKeyExpiresAt ?? Infinity,
  );
  return {
    ctx: { ...ctx, admission },
    payer: { kind: "application" as const, actor, availableUsd, expiresAt },
  };
}

export async function settleReadOnlyApplicationInference(input: {
  actor: AppInferenceFundingActor;
  logicalOperationId: string;
  requestDigest: string;
  actualCost: number;
}): Promise<CreditReconciliationResult | null> {
  const actual = money(input.actualCost);
  if (actual === "0.000000") return null;
  const request: AppInferenceFundingRequest = {
    actor: input.actor,
    logicalOperationId: input.logicalOperationId,
    requestDigest: input.requestDigest,
    estimatedAmountUsd: actual,
  };
  await appInferenceFundingService.reserve(request);
  const collected = await appInferenceFundingService.settle({
    ...request,
    actualAmountUsd: actual,
  });
  return {
    reservedAmount: Number(actual),
    actualCost: Number(actual),
    collectedAmount: Number(collected.collectedAmountUsd),
    reservationTransactionId: collected.infrastructureDebitTransactionId,
    settlementTransactionIds: [collected.infrastructureDebitTransactionId],
    adjustmentType: "none",
  };
}

/** Translates only typed app-funding denials; unexpected database failures remain unavailable. */
export function appInferenceErrorResponse(error: unknown): Response | null {
  if (!(error instanceof ElizaError) || !error.code.startsWith("APP_INFERENCE_")) return null;
  const status = [
    "APP_INFERENCE_PAIR_CONFLICT",
    "APP_INFERENCE_RESERVATION",
    "APP_INFERENCE_PROJECTION_UNAVAILABLE",
  ].includes(error.code)
    ? 503
    : [
          "APP_INFERENCE_OUTCOME_UNKNOWN",
          "APP_INFERENCE_OPERATION_COMPLETE",
          "APP_INFERENCE_REPLAY_CONFLICT",
        ].includes(error.code)
      ? 409
      : [
            "APP_INFERENCE_ALLOWANCE_INSUFFICIENT",
            "APP_INFERENCE_INFRASTRUCTURE_INSUFFICIENT",
          ].includes(error.code)
        ? 402
        : ["APP_INFERENCE_REQUEST", "APP_INFERENCE_AMOUNT", "APP_INFERENCE_ENVIRONMENT"].includes(
              error.code,
            )
          ? 400
          : 403;
  return Response.json(
    { error: { code: error.code, type: "app_inference_error", message: error.message } },
    { status },
  );
}
